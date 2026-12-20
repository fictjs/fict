/**
 * Fict Reactive DOM Binding System
 *
 * This module provides the core mechanisms for reactive DOM updates.
 * It bridges the gap between Fict's reactive system (signals, effects)
 * and the DOM, enabling fine-grained updates without a virtual DOM.
 *
 * Design Philosophy:
 * - Explicitly marked getter functions are treated as reactive
 * - Static values are applied once without tracking
 * - The compiler transforms JSX expressions to use these primitives
 */

import {
  cleanupPosition,
  disposeRegistration,
  unregisterCleanup,
  EVENT_CLEANUPS,
  type EventSlot,
} from './cleanup-list'
import {
  $$EVENTS,
  Aliases,
  DelegatedEvents,
  getUnitlessStyles,
  ChildProperties,
  normalizeSVGAttributeName,
  resolveNamespacedAttribute,
} from './constants'
import { DelegatedEventNames } from './delegated-events'
import { createElement } from './dom'
import { isNodeLike } from './dom-guards'
import { assertValidDOMAttributeName, assertSimpleAttribute } from './dom-names'
import { resolveParentRenderNamespace } from './dom-namespace'
import {
  createRenderBinding,
  createRenderTransaction,
  createTargetBinding,
  createSnapshotBinding,
} from './effect'
import { isPropGetter, isNonReactiveFn, isExplicitReactiveFn, reactive } from './function-markers'
import {
  claimChildRange,
  hydrateFragment,
  getPendingHydrationRepairToken,
  suppressHydrationClaimsForPendingRepair,
  finalizePendingHydrationRepair,
  hydrateRange,
  isHydratingActive,
} from './hydration'
import { registerInputValueSetter, syncInputValue } from './input-value'
import {
  createRootContext,
  deferRootRefAssignments,
  destroyRoot,
  flushDeferredRefAssignments,
  flushOnMount,
  getCurrentRoot,
  handleError,
  handleSuspend,
  pushRoot,
  popRoot,
  queueDeferredRefAssignment,
  registerManagedEffectCleanup,
  registerRootCleanup,
  resolveParentOwnerDocument,
  withRootContext,
  type RootContext,
} from './lifecycle'
import { toNodeArray, removeNodes, insertNodesBefore } from './node-ops'
import { runOutsideComponentRender } from './render-phase'
import { tryRollback } from './rollback'
import { createScopeHost, __fictIsSSR } from './resume-context'
import { batch } from './scheduler'
import {
  registerSelectDefaultSetter,
  registerSelectValueSetter,
  syncSelectValue,
} from './select-value'
import { signal, untrack, getBatchDepth, isSignal, isComputed, isAsyncRejection } from './signal'
import type { Cleanup, FictNode, FictVNode } from './types'
import { createVNodeReconciler, type VNodePlan } from './vnode-reconcile'

const ATTR_CACHE = Symbol('fict:attr')
const PROP_CACHE = Symbol('fict:prop')
const STYLE_CACHE = Symbol('fict:style')
const CLASS_STATE_CACHE = Symbol('fict:class-state')
const EVENT_LISTENER_CACHE = Symbol('fict:event-listener-cache')
const REF_ASSIGN_CACHE = Symbol('fict:ref-assign-cache')
const SPREAD_STATE_CACHE = Symbol('fict:spread-state-cache')
const EVENT_ERROR_ROOTS = new WeakMap<EventTarget, RootContext>()
const EVENT_INPUT = /* @__PURE__ */ Symbol('fict:event-input')

// Generic listeners share the root's group drain. A compiled snapshot
// uses its own cleanup slot and inherits the callback's shared fields.
interface ListenerEvent extends EventSlot {
  invoke: EventListener
  handler: EventListenerOrEventListenerObject | EventHandlerTuple | null | undefined
  rootRef: RootContext | undefined
  node: Element
  binding?: { current: ListenerEvent | undefined }
  key: string | number
  eventName: string
}

interface DelegatedRegistration {
  eventName: string
  key: string
  invoke: EventListener
  unlink(this: IndexedListener): void
  [disposeRegistration](): void
}

interface TemplateEvent extends DelegatedRegistration {
  index: number
  rootRef: RootContext | undefined
  node: Element
  handler: () => ListenerEvent['handler']
}

interface SnapshotDescriptor extends DelegatedRegistration {
  data: string
  expand(host: InlineRow): SnapshotEvent
  handler: EventListener
}
interface SnapshotEvent extends SnapshotDescriptor {
  index: number
  rootRef: RootContext | undefined
  node: Element
  [EVENT_INPUT]: unknown
}

type IndexedListener = SnapshotEvent | TemplateEvent
type OwnedEvent = IndexedListener | ListenerEvent
type Invoker<T extends OwnedEvent = ListenerEvent> = EventListener & { [EVENT_CLEANUPS]: T }
type DelegatedHost = Element &
  Record<string, EventListener | undefined> & {
    [EVENT_CLEANUPS]?: OwnedEvent | SnapshotDescriptor | undefined
  }

const enum DelegatedMarker {
  DataOnly = '__fictDataOnly',
  DataOnlyPlain = '__fictDataOnlyPlain',
}

export function configureRootForDOMParent(
  root: RootContext,
  parent: Node | null | undefined,
  fallbackOwner: Document,
): void {
  root.ownerDocument = resolveParentOwnerDocument(parent, root.ownerDocument ?? fallbackOwner)
  root.renderNamespace = resolveParentRenderNamespace(parent, root.renderNamespace)
}

export function isRootDisposed(root: RootContext | undefined): boolean {
  return root?.destroying === true || root?.destroyed === true
}

export function rollbackRootAfterFailure(root: RootContext): void {
  root.rollingBack = true
  tryRollback(destroyRoot, root)
}

type EventHandlerTuple = [EventListenerOrEventListenerObject, unknown, string?]

// Group large sets by the three option bits. Each bucket can reuse the
// original event name, including user-defined names, without encoding it.
type NativeListenerIndex = Map<OwnedEvent['key'], Map<string, Invoker>>
type EventHost = Element & {
  [EVENT_LISTENER_CACHE]?: Invoker | Invoker[] | NativeListenerIndex | undefined
}

interface AssignedRefState {
  cleanup: Cleanup
  owner: RootContext | undefined
  value: (next: unknown) => void
}

export interface SpreadLayer {
  owner: RootContext | undefined
  props: Record<string, unknown>
  excludedProps?: ReadonlySet<string> | undefined
  namespace: boolean | 'mathml'
  skipChildren: boolean
}

type ChildWriter = (node: Element, value: FictNode) => void

interface SpreadState {
  // Only spread() layers may assign children. Keep the writer through removal
  // of their last layer so it can still release the previous child range.
  writeChildren?: ChildWriter
  retained?: string[]
  layers: SpreadLayer[]
  prevProps: Record<string, unknown>
}

function asEventNode(value: unknown): Node | null {
  return value && typeof (value as Node).nodeType === 'number' ? (value as Node) : null
}

export function setEventErrorRoot(node: Node, root: RootContext): void {
  EVENT_ERROR_ROOTS.set(node, root)
  node.childNodes.forEach(child => setEventErrorRoot(child, root))
}

function getEventErrorRoot(node: EventTarget | null | undefined): RootContext | undefined {
  let current = asEventNode(node)
  while (current) {
    const root = EVENT_ERROR_ROOTS.get(current)
    if (root) return root
    current = current.parentNode
  }
  return undefined
}

const PROPERTY_BINDING_KEYS = new Set([
  'value',
  'defaultValue',
  'checked',
  'selected',
  'disabled',
  'readOnly',
  'multiple',
  'muted',
])

// Only live state and defaults whose attribute names differ need property writes.
// Ordinary HTML attributes must support removal, even when a read-only DOM
// property has the same name (for example input.form and input.list).
const propertyAliases = /* @__PURE__ */ (() =>
  new Map(
    ['defaultChecked', 'defaultSelected', 'defaultMuted', 'preservesPitch', 'readOnly'].map(key => [
      key.toLowerCase(),
      key,
    ]),
  ))()

export function domPropertyName(key: string): string | undefined {
  if (PROPERTY_BINDING_KEYS.has(key) || key === 'indeterminate' || key === 'async') return key
  return propertyAliases.get(key.toLowerCase())
}

export function isStandardEventKey(prop: string): boolean {
  const marker = prop[2]
  return (
    prop.startsWith('on') &&
    prop.length > 2 &&
    marker !== undefined &&
    marker >= 'A' &&
    marker <= 'Z'
  )
}

const STYLE_PROP_CACHE = new Map<string, string>()
const hasOwn = Object.prototype.hasOwnProperty
export const propertyIsEnumerable = Object.prototype.propertyIsEnumerable

function readDangerouslySetInnerHTML(
  value: unknown,
): { found: true; html: unknown } | { found: false } {
  if (value == null || typeof value !== 'object') return { found: false }
  if (!hasOwn.call(value, '__html')) return { found: false }
  return { found: true, html: (value as Record<string, unknown>).__html }
}

// ============================================================================
// Type Definitions
// ============================================================================

/** A reactive value that can be either static or a getter function */
export type MaybeReactive<T> = T | (() => T)

/** Internal type for createElement function reference */
export type CreateElementFn = (node: FictNode) => Node

/** Handle returned by conditional/list bindings for cleanup */
export interface BindingHandle {
  /** Marker node(s) used for positioning */
  marker: Comment | DocumentFragment
  /** Flush pending content - call after markers are inserted into DOM */
  flush?: () => void
  /** Dispose function to clean up the binding */
  dispose: Cleanup
}

export interface ConditionalBindingOptions {
  /** Render the original falsy left operand of a logical AND expression. */
  preserveFalsy?: boolean
  /**
   * When true, track signal reads inside active branch render callbacks and
   * re-run the branch callback on updates even if the top-level condition stays
   * the same. This preserves reactivity for control-flow callbacks that cannot
   * be lowered into fine-grained bindings.
   */
  trackBranchReads?: boolean
}

/** Managed child node with its dispose function */
// ============================================================================
// Utility Functions
// ============================================================================

/**
 * Check if a value is reactive (a marked getter function that returns a value).
 *
 * A value is considered reactive if:
 * 1. It's a signal or computed value created by the runtime (marked with Symbol)
 * 2. It's a prop getter or compiler-generated getter marked by the runtime
 * 3. It's explicitly marked with reactive(fn)
 *
 * NOT considered reactive:
 * - Plain callbacks, including zero-argument callbacks
 * - Effect disposers
 * - Effect scopes
 *
 * @param value - The value to check
 * @returns true if the value is a reactive getter
 *
 * @example
 * ```ts
 * const [count, setCount] = createSignal(0)
 * isReactive(count)          // true - signal accessor
 * isReactive(reactive(() => 42)) // true - explicit getter
 * isReactive(() => 42)       // false - plain callback/function value
 * isReactive((x) => x)       // false - takes argument
 * isReactive('hello')        // false - not a function
 * isReactive(effectDisposer) // false - effect cleanup function
 * ```
 */
export function isReactive(value: unknown): value is () => unknown {
  if (typeof value !== 'function') return false

  // Explicit non-reactive marker always wins.
  if (isNonReactiveFn(value)) return false

  return isSignal(value) || isComputed(value) || isPropGetter(value) || isExplicitReactiveFn(value)
}

// The marker-based check also covers regular callbacks in event bindings.
export { isReactive as isStrictlyReactive }

export { nonReactive, reactive } from './function-markers'

/**
 * Mark a compiler-generated getter as reactive.
 * @internal Compiler/runtime ABI helper; use reactive(fn) in user-authored code.
 */
export function __fictReactive<T>(fn: () => T): () => T {
  return reactive(fn)
}

/**
 * Unwrap a potentially reactive value to get the actual value
 */
export function unwrap<T>(value: MaybeReactive<T>): T {
  return isReactive(value) ? (value as () => T)() : value
}

function callEventFunction(
  fn: EventListener,
  receiver: EventTarget | undefined,
  event: Event,
  hasData: boolean,
  dataOnly: boolean,
  data: unknown,
): unknown {
  if (!hasData) return fn.call(receiver, event)
  if (dataOnly) return (fn as (data: unknown) => unknown).call(receiver, data)
  return (fn as (data: unknown, e: Event) => unknown).call(receiver, data, event)
}

/**
 * Invoke an event handler or handler accessor in a safe way.
 * Supports handlers that return another handler and handlers that expect an
 * optional data payload followed by the event.
 */
export function callEventHandler(
  handler: EventListenerOrEventListenerObject | null | undefined,
  event: Event,
  node?: EventTarget | null,
  data?: unknown,
  dataOnly = false,
  plainThis = false,
  hasDataOverride?: boolean,
): void {
  if (!handler) return

  const context = plainThis
    ? undefined
    : ((node ?? event.currentTarget ?? undefined) as EventTarget | undefined)
  const hasData = hasDataOverride ?? (dataOnly || data !== undefined)
  if (typeof handler === 'function') {
    const result = callEventFunction(handler, context, event, hasData, dataOnly, data)
    // Handler accessors can resolve to a handler. Only follow one level.
    if (typeof result === 'function' && result !== handler) {
      callEventFunction(result as EventListener, context, event, hasData, dataOnly, data)
      return
    }
    handler = result as EventListenerObject | undefined
  }
  if (handler && typeof handler.handleEvent === 'function') {
    handler.handleEvent.call(handler, event)
  }
}

// ============================================================================
// Text Binding
// ============================================================================

/**
 * Create a text node that reactively updates when the value changes.
 *
 * @example
 * ```ts
 * // Static text
 * createTextBinding("Hello")
 *
 * // Reactive text
 * createTextBinding(reactive(() => $count()))
 * ```
 */
export function createTextBinding(
  value: MaybeReactive<unknown>,
  owner?: Document | Node | null,
): Text {
  const textOwnerDocument =
    owner && 'nodeType' in owner
      ? owner.nodeType === 9
        ? (owner as Document)
        : ((owner as Node).ownerDocument ?? document)
      : document
  const text = textOwnerDocument.createTextNode('')

  if (isReactive(value)) {
    // Reactive: create effect to update text when value changes
    createTargetBinding(value as () => unknown, text, setText, true)
  } else {
    // Static: set once
    setText(text, value)
  }

  return text
}

/**
 * Bind a reactive value to an existing text node.
 * This is a convenience function for binding to existing DOM nodes.
 */
export function bindText(textNode: Text, getValue: () => unknown, ownerOnly = false): Cleanup {
  return createTargetBinding(getValue, textNode, setText, ownerOnly)
}

/**
 * Bind a reactive value to an element's textContent.
 * Used for raw-text/RCDATA elements where parser comment slots become text.
 */
export function bindTextContent(el: Element, getValue: () => unknown, ownerOnly = false): Cleanup {
  return createTargetBinding(getValue, el, setTextContent, ownerOnly)
}

/**
 * Compare with the live text so external edits can be repaired.
 * This is the low-level primitive used by compiled render effects.
 */
export function setText(textNode: Text, value: unknown): void {
  const next = formatTextValue(value)
  if (textNode.data !== next) {
    textNode.data = next
    syncSelectValue(textNode)
  }
}

// Writing .value makes the browser stop mirroring a textarea's default.
// Mirror it only after control is released, until the live value diverges
// from our last write. A later default can coincide with a user edit.
const RELEASED_VALUE = Symbol('fict:released-value')
type ReleasedTextarea = HTMLTextAreaElement & { [RELEASED_VALUE]?: string }

export function syncTextareaDefault(
  el: Element,
  release = false,
  props?: Record<string, unknown>,
): void {
  if (el.localName !== 'textarea') return
  const field = el as ReleasedTextarea
  if (
    (props && ('value' in props || 'prop:value' in props)) ||
    (!release && field.value !== field[RELEASED_VALUE])
  ) {
    delete field[RELEASED_VALUE]
    return
  }
  if (field.value !== field.defaultValue) field.value = field.defaultValue
  field[RELEASED_VALUE] = field.value
}

/**
 * Patch element textContent with the same formatting semantics as text nodes.
 */
export function setTextContent(el: Element, value: unknown): void {
  const next = formatTextValue(value)
  if (el.textContent !== next) {
    el.textContent = next
    syncTextareaDefault(el)
    syncSelectValue(el)
  }
}

/**
 * Format a value for text content
 */
function formatTextValue(value: unknown): string {
  if (value == null || typeof value === 'boolean') {
    return ''
  }
  return String(materializeTextValue(value))
}

function materializeTextValue(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(materializeTextValue)
  if (!value || typeof value !== 'object' || isNodeLike(value)) return value
  const candidate = value as Partial<FictVNode>
  if (
    (typeof candidate.type === 'string' ||
      typeof candidate.type === 'symbol' ||
      typeof candidate.type === 'function') &&
    hasOwn.call(candidate, 'props')
  ) {
    return createElement(candidate as FictVNode)
  }
  return value
}

// ============================================================================
// Attribute Binding
// ============================================================================

/** Attribute setter function type */
export type AttributeSetter = (el: Element, key: string, value: unknown) => void

function shouldStringifyBooleanAttribute(key: string): boolean {
  const normalized = key.toLowerCase()
  return (
    normalized === 'draggable' ||
    normalized === 'contenteditable' ||
    normalized === 'spellcheck' ||
    normalized.startsWith('aria-') ||
    normalized.startsWith('data-')
  )
}

const EVENT_NAMES_WITH_MODIFIER_SUFFIX = ['GotPointerCapture', 'LostPointerCapture'] as const

function parseModifierSuffixes(
  suffix: string,
): { capture: boolean; passive: boolean; once: boolean } | null {
  let rest = suffix
  const modifiers = { capture: false, passive: false, once: false }
  while (rest.length > 0) {
    if (rest.startsWith('Capture')) {
      modifiers.capture = true
      rest = rest.slice('Capture'.length)
      continue
    }
    if (rest.startsWith('Passive')) {
      modifiers.passive = true
      rest = rest.slice('Passive'.length)
      continue
    }
    if (rest.startsWith('Once')) {
      modifiers.once = true
      rest = rest.slice('Once'.length)
      continue
    }
    return null
  }
  return modifiers
}

export function parseEventNameWithModifiers(eventName: string): {
  eventName: string
  capture: boolean
  passive: boolean
  once: boolean
} {
  for (const knownEventName of EVENT_NAMES_WITH_MODIFIER_SUFFIX) {
    if (!eventName.startsWith(knownEventName)) continue
    const modifiers = parseModifierSuffixes(eventName.slice(knownEventName.length))
    if (!modifiers) continue
    return { eventName: knownEventName, ...modifiers }
  }

  let baseEventName = eventName
  const modifiers = { capture: false, passive: false, once: false }
  let changed = true
  while (changed) {
    changed = false
    if (baseEventName.endsWith('Capture')) {
      baseEventName = baseEventName.slice(0, -7)
      modifiers.capture = true
      changed = true
    }
    if (baseEventName.endsWith('Passive')) {
      baseEventName = baseEventName.slice(0, -7)
      modifiers.passive = true
      changed = true
    }
    if (baseEventName.endsWith('Once')) {
      baseEventName = baseEventName.slice(0, -4)
      modifiers.once = true
      changed = true
    }
  }

  return { eventName: baseEventName, ...modifiers }
}

export function parseDOMEvent(key: string): { name: string; options?: AddEventListenerOptions } {
  const { eventName, capture, passive, once } = parseEventNameWithModifiers(key.slice(2))
  const name = eventName.toLowerCase()
  if (!capture && !passive && !once) return { name }
  const options: AddEventListenerOptions = {}
  if (capture) options.capture = true
  if (passive) options.passive = true
  if (once) options.once = true
  return { name, options }
}

/**
 * Create a reactive attribute binding on an element.
 *
 * @example
 * ```ts
 * // Static attribute
 * createAttributeBinding(button, 'disabled', false, setAttribute)
 *
 * // Reactive attribute
 * createAttributeBinding(button, 'disabled', reactive(() => !$isValid()), setAttribute)
 * ```
 */
export function createAttributeBinding(
  el: Element,
  key: string,
  value: MaybeReactive<unknown>,
  setter: AttributeSetter,
): void {
  if (isReactive(value)) {
    // Reactive: create effect to update attribute when value changes
    createRenderBinding(value as () => unknown, next => setter(el, key, next))
  } else {
    // Static: set once
    setter(el, key, value)
  }
}

/**
 * Bind a reactive value to an element's attribute.
 */
export function bindAttribute(
  el: Element,
  key: string,
  getValue: () => unknown,
  ownerOnly = false,
): Cleanup {
  return createRenderBinding(getValue, next => setAttr(el, key, next), undefined, ownerOnly)
}

/**
 * Bind a reactive value to an explicitly boolean attribute.
 */
export function bindBooleanAttribute(
  el: Element,
  key: string,
  getValue: () => unknown,
  ownerOnly = false,
): Cleanup {
  return createRenderBinding(
    getValue,
    next => setBooleanAttribute(el, key, next),
    undefined,
    ownerOnly,
  )
}

export function syncFormAttribute(el: Element, key: string): void {
  syncInputValue(el, key)
  if (key === 'value' || key === 'selected') syncSelectValue(el)
}

/**
 * Patch an explicitly boolean attribute, independent of normal attribute stringification rules.
 */
export function setBooleanAttribute(el: Element, key: string, value: unknown): void {
  assertValidDOMAttributeName(key)
  if (value) el.setAttribute(key, '')
  else el.removeAttribute(key)
}

function attributeCache(el: Element): Record<string, unknown> {
  const cacheTarget = el as unknown as Record<PropertyKey, unknown>
  return (
    (cacheTarget[ATTR_CACHE] as Record<string, unknown> | undefined) ??
    (cacheTarget[ATTR_CACHE] = Object.create(null))
  )
}

/** @internal A closed HTML leaf reads a string literal from its props.
 * Keep tracking, the attribute cache and failure boundary intact. The compiler
 * excludes namespaced attributes and custom elements. */
export function __fictBindStringAttribute(
  el: Element,
  key: string,
  read: () => string,
  ownerOnly = false,
): Cleanup {
  return createRenderBinding(
    read,
    value => {
      assertSimpleAttribute(key)
      const cache = attributeCache(el)
      const write = cache[key] !== value || el.getAttribute(key) !== value
      if (write) el.setAttribute(key, value)
      cache[key] = value
      if (write) syncFormAttribute(el, key)
    },
    undefined,
    ownerOnly,
  )
}

/**
 * Patch attribute value with per-node, per-attribute cache.
 */
export function setAttr(el: Element, key: string, value: unknown): void {
  const namespaced = resolveNamespacedAttribute(key)
  const attrCache = attributeCache(el)
  const next = attributeValue(key, value, !!namespaced)
  const written = writeDOMAttribute(el, key, next, attrCache[key] === value, namespaced)
  attrCache[key] = value
  if (written && !namespaced) syncFormAttribute(el, key)
}

export function attributeValue(key: string, value: unknown, namespaced = false): string | null {
  if (typeof value === 'boolean' && (namespaced || !shouldStringifyBooleanAttribute(key))) {
    return value ? '' : null
  }
  return value == null ? null : String(value)
}

export function writeDOMAttribute(
  el: Element,
  key: string,
  value: string | null,
  checkCurrent: boolean,
  namespaced?: ReturnType<typeof resolveNamespacedAttribute>,
): boolean {
  if (namespaced) {
    const { namespace, qualifiedName, localName } = namespaced
    assertValidDOMAttributeName(qualifiedName, true, namespace)
    if (checkCurrent && el.getAttributeNS(namespace, localName) === value) return false
    if (value === null) el.removeAttributeNS(namespace, localName)
    else el.setAttributeNS(namespace, qualifiedName, value)
  } else {
    assertValidDOMAttributeName(key)
    if (checkCurrent && el.getAttribute(key) === value) return false
    if (value === null) el.removeAttribute(key)
    else el.setAttribute(key, value)
  }
  return true
}

function writeTextProperty(el: Element, value: unknown, state: { previous: unknown }): void {
  const { previous } = state
  const next = value == null ? '' : value
  if (previous !== false && previous === value && el.textContent === next) return
  el.textContent = next as string
  // Option text supplies its value when the value attribute is absent.
  syncSelectValue(el)
  // Only string and nullish inputs can match the live text. Coercible
  // objects may change between reads and can retain arbitrary graphs.
  state.previous = value == null || typeof value === 'string' ? value : false
}

/** @internal The compiler hoists just the reader. Each call still gets
 * its own graph node, DOM target, previous value and cleanup scope. */
export function __fictRowText<T>(el: Element, read: (item: T) => unknown, item: T): void {
  createSnapshotBinding(read, item, el, writeTextProperty)
}

export function __fictRowClass<T>(
  el: Element,
  read: (item: T) => Parameters<typeof setClass>[1],
  item: T,
): void {
  createSnapshotBinding(read, item, el, setClass)
}

/** @internal Only a compiler-proven string projection can skip class maps. */
export function __fictRowStringClass<T>(el: Element, read: (item: T) => string, item: T): void {
  createSnapshotBinding(read, item, el, writeStringClass)
}

/**
 * Bind a reactive value to an element's property.
 */
export function bindProperty(
  el: Element,
  key: string,
  getValue: () => unknown,
  ownerOnly = false,
): Cleanup {
  if (key === 'textContent') {
    // A fixed property needs no per-element property dictionary. Keep property
    // coercion (including booleans/objects) distinct from JSX text formatting,
    // and check the live DOM so an external mutation is repaired on the next run.
    return createTargetBinding(getValue, el, writeTextProperty, ownerOnly)
  }
  return createRenderBinding(getValue, next => setProp(el, key, next), undefined, ownerOnly)
}

const linkPrototypes = {
  a: 'HTMLAnchorElement',
  area: 'HTMLAreaElement',
  base: 'HTMLBaseElement',
  link: 'HTMLLinkElement',
} as const

/** Native reflected attributes preserve absence, while customized setters own their property. */
export function reflectedAttributeSetter(el: Element, prop: string): AttributeSetter | undefined {
  const tag = el.localName
  if (prop === 'defaultValue' && (tag === 'select' || tag === 'input' || tag === 'textarea'))
    return setProp
  const name =
    prop === 'value' && tag === 'option'
      ? 'HTMLOptionElement'
      : prop === 'href' && hasOwn.call(linkPrototypes, tag)
        ? linkPrototypes[tag as keyof typeof linkPrototypes]
        : undefined
  if (!name) return undefined
  const builtin =
    el.ownerDocument.defaultView?.[name]?.prototype ??
    Object.getPrototypeOf(el.ownerDocument.createElement(tag))
  for (
    let proto: object | null = el;
    proto && proto !== builtin;
    proto = Object.getPrototypeOf(proto)
  ) {
    if (Object.getOwnPropertyDescriptor(proto, prop)?.set) return setProp
  }
  return setAttr
}

/** Dispatch a custom-element value without inventing properties for HTML attributes. */
export function setCustomElementProp(el: Element, key: string, value: unknown): void {
  const setter = reflectedAttributeSetter(el, key)
  if (setter) return setter(el, key, value)
  if (key === 'htmlFor') key = 'for'
  if (key === 'is' || key.startsWith('data-') || key.startsWith('aria-')) {
    setAttr(el, key, value)
    return
  }
  const property = key in el ? key : toPropertyName(key)
  if (
    property in el ||
    (value !== null && (typeof value === 'object' || typeof value === 'function'))
  ) {
    setProp(el, property, value)
  } else {
    setAttr(el, key, value)
  }
}

export function bindCustomElementProp(
  el: Element,
  key: string,
  getValue: () => unknown,
  ownerOnly = false,
): Cleanup {
  return createRenderBinding(
    getValue,
    next => setCustomElementProp(el, key, next),
    undefined,
    ownerOnly,
  )
}

function isHTMLSelect(el: Element): el is HTMLSelectElement {
  return el.localName === 'select' && el.namespaceURI === 'http://www.w3.org/1999/xhtml'
}

/**
 * Patch DOM property with per-node, per-property cache.
 */
export function setProp(el: Element, key: string, value: unknown): void {
  if (key === 'dangerouslySetInnerHTML') {
    const htmlValue = readDangerouslySetInnerHTML(value)
    if (htmlValue.found) {
      const nextHtml = isReactive(htmlValue.html) ? htmlValue.html() : htmlValue.html
      setProp(el, 'innerHTML', nextHtml)
    } else if (value == null) {
      setProp(el, 'innerHTML', '')
    }
    return
  }
  const cacheTarget = el as unknown as Record<PropertyKey, unknown>
  const propCache =
    (cacheTarget[PROP_CACHE] as Record<string, unknown> | undefined) ??
    (cacheTarget[PROP_CACHE] = Object.create(null))
  const next = normalizePropertyValue(key, value)
  if (
    propCache[key] === value &&
    (key !== 'value' || !isHTMLSelect(el)) &&
    (el as unknown as Record<string, unknown>)[key] === next
  ) {
    return
  }
  setElementProperty(el, key, next)
  propCache[key] = value
}

/**
 * Set a property on an element, ensuring nullish values clear sensibly.
 */
export function setProperty(el: Element, key: string, value: unknown): void {
  setElementProperty(el, key, normalizePropertyValue(key, value, true))
}

function setElementProperty(el: Element, key: string, value: unknown): void {
  // linkedom exposes select.value as a getter, and some server DOMs select
  // every duplicate value. Apply the browser's first-match algorithm directly
  // so client and SSR output agree.
  if (key === 'defaultValue' && isHTMLSelect(el)) {
    registerSelectDefaultSetter(el, () => {
      const multiple = el.multiple || el.hasAttribute('multiple')
      const values = new Set((multiple && Array.isArray(value) ? value : [value]).map(String))
      let matched = false
      for (const option of Array.from(el.options)) {
        const selected: boolean = (multiple || !matched) && values.has(selectOptionValue(option))
        if (option.hasAttribute('selected') !== selected)
          option.toggleAttribute('selected', selected)
        matched ||= selected
      }
    })
    syncSelectValue(el)
    return
  }
  if (key === 'value' && isHTMLSelect(el)) {
    const apply = () => applySelectValue(el, value)
    registerSelectValueSetter(el, apply)
    apply()
    return
  }
  if (
    key === 'value' &&
    el.localName === 'input' &&
    el.namespaceURI === 'http://www.w3.org/1999/xhtml'
  ) {
    registerInputValueSetter(el, () => setOrdinaryElementProperty(el, key, value))
  }
  setOrdinaryElementProperty(el, key, value)
  syncInputValue(el, key)
  if (
    el.localName === 'option' ||
    key === 'textContent' ||
    key === 'innerHTML' ||
    (key === 'multiple' && isHTMLSelect(el))
  ) {
    syncSelectValue(el)
  }
}

function selectOptionValue(option: HTMLOptionElement): string {
  // A browser supplies the HTML option text algorithm through its value getter.
  // Server DOMs without option.text need the same script exclusion and ASCII whitespace rules.
  if (option.hasAttribute('value') || typeof option.text === 'string') return option.value
  function text(node: Node): string {
    if (node.nodeType === 3) return node.nodeValue ?? ''
    if ((node as Element).localName === 'script') return ''
    return Array.from(node.childNodes, text).join('')
  }
  return text(option)
    .replace(/[\t\n\f\r ]+/g, ' ')
    .replace(/^ | $/g, '')
}

function applySelectValue(select: HTMLSelectElement, value: unknown): void {
  if (Array.isArray(value) && (select.multiple || select.hasAttribute('multiple'))) {
    const values = new Set(value.map(item => String(item)))
    for (const option of Array.from(select.options)) {
      setOrdinaryElementProperty(option, 'selected', values.has(selectOptionValue(option)))
    }
    return
  }
  // Trust a conforming platform setter, including for customized options.
  // Getter-only or duplicate-selecting server DOMs fall through to repair.
  if (
    Reflect.set(select, 'value', value) &&
    (hasOwn.call(select, 'selectedOptions') || select.selectedOptions.length < 2)
  ) {
    return
  }
  const expected = '' + ((value ?? '') as string)
  const options = Array.from(select.options)
  const matched = options.find(option => selectOptionValue(option) === expected)
  for (const option of options) option.selected = false
  if (matched) matched.selected = true
  else select.selectedIndex = -1
}

const serverControlledFields = new WeakSet<Element>()

function setOrdinaryElementProperty(el: Element, key: string, value: unknown): void {
  if (createScopeHost && __fictIsSSR() && el.namespaceURI === 'http://www.w3.org/1999/xhtml') {
    // These live properties are not consistently reflected by server DOMs
    // (checked/selected/muted are also deliberately unreflected in browsers).
    // SSR must encode their initial state in HTML before child setup, notably
    // so option selection observes a select's multiple attribute.
    const tag = el.localName
    if (tag === 'input' || tag === 'textarea') {
      if (key === 'value') serverControlledFields.add(el)
      if (key === 'defaultValue') {
        if (!serverControlledFields.has(el)) {
          if (tag === 'input') el.setAttribute('value', String(value ?? ''))
          else el.textContent = String(value ?? '')
        }
        return
      }
    }
    let attribute: string | undefined
    if (tag === 'input' && (key === 'checked' || key === 'defaultChecked')) {
      attribute = 'checked'
    } else if (tag === 'option' && (key === 'selected' || key === 'defaultSelected')) {
      attribute = 'selected'
    } else if (
      (tag === 'video' || tag === 'audio') &&
      (key === 'muted' || key === 'defaultMuted')
    ) {
      attribute = 'muted'
    } else if ((tag === 'input' || tag === 'textarea') && key === 'readOnly') {
      attribute = 'readonly'
    } else if ((tag === 'input' || tag === 'select') && key === 'multiple') {
      attribute = 'multiple'
    }
    if (attribute) {
      // linkedom's option.selected setter deselects siblings even for a
      // multiple select or a false assignment. Its getter reads the attribute,
      // so write the initial selection directly and let HTML parsing resolve
      // single-select defaults in the browser.
      if (tag !== 'option') (el as unknown as Record<string, unknown>)[key] = value
      if (value) el.setAttribute(attribute, '')
      else el.removeAttribute(attribute)
      return
    }
  }
  ;(el as unknown as Record<string, unknown>)[key] = value
}

function normalizePropertyValue(key: string, value: unknown, force = false): unknown {
  if (value == null && (force || PROPERTY_BINDING_KEYS.has(key))) {
    return key === 'checked' || key === 'selected' ? false : ''
  }
  return value
}

// ============================================================================
// Style Binding
// ============================================================================

/**
 * Apply styles to an element, supporting reactive style objects/strings.
 */
export function createStyleBinding(
  el: Element,
  value: MaybeReactive<string | Record<string, string | number> | null | undefined>,
): void {
  if (isReactive(value)) {
    bindStyle(el, value as () => string | Record<string, string | number> | null)
  } else {
    setStyle(el, value)
  }
}

/**
 * Bind a reactive style value to an existing element.
 */
export function bindStyle(
  el: Element,
  getValue: () => string | Record<string, string | number> | null | undefined,
  ownerOnly = false,
): Cleanup {
  return createTargetBinding(getValue, el, setStyle, ownerOnly)
}

/**
 * Patch style value with cached previous style payload.
 */
export function setStyle(
  el: Element,
  value: string | Record<string, string | number> | null | undefined,
): void {
  const target = el as Element & { style: CSSStyleDeclaration }
  const cache = target as unknown as Record<PropertyKey, unknown>
  const prev = cache[STYLE_CACHE]
  if (typeof value === 'string' && prev === value) return
  if (value == null && prev == null) return
  cache[STYLE_CACHE] = applyStyle(target, value, prev)
}

/** Return a snapshot shared by direct bindings, spreads and reconciled VNodes. */
function applyStyle(
  el: Element & { style: CSSStyleDeclaration },
  value: unknown,
  prev: unknown,
): unknown {
  if (typeof value === 'string') {
    el.style.cssText = value
    return value
  }

  // Read each own style once, before changing the DOM. The source may be
  // mutated in place, so it cannot serve as the next diff's previous value.
  const styles: Record<string, unknown> | null =
    value && typeof value === 'object' ? { ...value } : null
  if (typeof prev === 'string') {
    el.style.cssText = ''
  } else if (prev && typeof prev === 'object') {
    for (const key of Object.keys(prev)) {
      if (!styles || !hasOwn.call(styles, key)) {
        el.style.removeProperty(normalizeStyleProperty(key))
      }
    }
  }

  if (!styles) return value
  for (const prop of Object.keys(styles)) {
    const v = styles[prop]
    const cssProperty = normalizeStyleProperty(prop)
    if (v == null) {
      el.style.removeProperty(cssProperty)
      continue
    }
    if (typeof v === 'number' && !cssProperty.startsWith('--')) {
      const unitless = getUnitlessStyles()
      if (!unitless.has(prop) && !unitless.has(cssProperty)) {
        el.style.setProperty(cssProperty, `${v}px`)
        continue
      }
    }
    el.style.setProperty(cssProperty, String(v))
  }
  return styles
}

function normalizeStyleProperty(prop: string): string {
  const cached = STYLE_PROP_CACHE.get(prop)
  if (cached) return cached
  const normalized = prop.includes('-') ? prop : prop.replace(/([A-Z])/g, '-$1').toLowerCase()
  STYLE_PROP_CACHE.set(prop, normalized)
  return normalized
}

// ============================================================================
// Class Binding
// ============================================================================

const SVG_NAMESPACE_URI = 'http://www.w3.org/2000/svg'

function setClassString(el: Element, value: string): void {
  if (el.namespaceURI === SVG_NAMESPACE_URI) {
    el.setAttribute('class', value)
  } else {
    el.className = value
  }
}

function getClassString(el: Element): string {
  if (el.namespaceURI === SVG_NAMESPACE_URI) {
    return el.getAttribute('class') ?? ''
  }
  const className = (el as HTMLElement).className
  return typeof className === 'string' ? className : (el.getAttribute('class') ?? '')
}

/**
 * Apply class to an element, supporting reactive class values.
 */
export function createClassBinding(
  el: Element,
  value: MaybeReactive<string | Record<string, boolean> | null | undefined>,
): void {
  if (isReactive(value)) {
    bindClass(el, value as () => string | Record<string, boolean> | null | undefined)
  } else {
    setClass(el, value)
  }
}

/**
 * Apply a classList object with independent incremental state.
 */
export function createClassListBinding(
  el: Element,
  value: MaybeReactive<Record<string, boolean> | null | undefined>,
): void {
  if (isReactive(value)) {
    let prev: Record<string, boolean> = {}
    createRenderBinding(value as () => Record<string, boolean> | null | undefined, next => {
      prev = applyClass(el, next, prev)
    })
  } else {
    applyClass(el, value, {})
  }
}

/**
 * Bind a reactive class value to an existing element.
 */
export function bindClass(
  el: Element,
  getValue: () => string | Record<string, boolean> | null | undefined,
  ownerOnly = false,
): Cleanup {
  return createTargetBinding(getValue, el, setClass, ownerOnly)
}

/**
 * Patch class value using per-node cached class state.
 */
export function setClass(
  el: Element,
  value: string | Record<string, boolean> | null | undefined,
): void {
  if (typeof value === 'string') return writeStringClass(el, value)
  const cache = el as Element & { [CLASS_STATE_CACHE]?: string | Record<string, boolean> }
  const prev = cache[CLASS_STATE_CACHE]
  if (typeof prev === 'string') setClassString(el, '')
  cache[CLASS_STATE_CACHE] = applyClass(el, value, prev)
}

// Share the cache with ordinary bindings. A class map written after a
// snapshot string must still clear that string before applying its keys.
function writeStringClass(el: Element, value: string): void {
  const cache = el as Element & { [CLASS_STATE_CACHE]?: string | Record<string, boolean> }
  if (cache[CLASS_STATE_CACHE] === value && getClassString(el) === value) return
  setClassString(el, value)
  cache[CLASS_STATE_CACHE] = value
}

/**
 * Toggle a class key (supports space-separated class names)
 */
function toggleClassKey(node: Element, key: string, value: boolean): void {
  const normalized = key.trim()
  if (!normalized) return
  const classNames = normalized.split(/\s+/)
  for (let i = 0, len = classNames.length; i < len; i++) {
    node.classList.toggle(classNames[i]!, value)
  }
}

/**
 * Apply a class value to an element using classList.toggle for efficient updates.
 * Returns the new prev state for tracking.
 */
function applyClass(el: Element, value: unknown, prev: unknown): Record<string, boolean> {
  const prevState = (prev && typeof prev === 'object' ? prev : {}) as Record<string, boolean>

  // Handle string value - full replacement
  if (typeof value === 'string') {
    setClassString(el, value)
    // Clear prev state since we're doing full replacement
    return {}
  }

  // Handle object value - incremental updates
  if (value && typeof value === 'object') {
    const classes = value as Record<string, boolean>
    const classKeys = Object.keys(classes)
    const prevKeys = Object.keys(prevState)

    // Remove classes that were true but are now false or missing
    for (let i = 0, len = prevKeys.length; i < len; i++) {
      const key = prevKeys[i]!
      if (!key || key === 'undefined' || classes[key]) continue
      toggleClassKey(el, key, false)
      delete prevState[key]
    }

    // Add classes that are now true
    for (let i = 0, len = classKeys.length; i < len; i++) {
      const key = classKeys[i]!
      const classValue = !!classes[key]
      if (!key || key === 'undefined' || prevState[key] === classValue || !classValue) continue
      toggleClassKey(el, key, true)
      prevState[key] = classValue
    }

    return prevState
  }

  // Handle null/undefined - clear all tracked classes
  if (!value) {
    for (const key of Object.keys(prevState)) {
      if (key && key !== 'undefined') {
        toggleClassKey(el, key, false)
      }
    }
    return {}
  }

  return prevState
}

/**
 * Exported classList function for direct use (compatible with dom-expressions)
 */
export function classList(
  node: Element,
  value: Record<string, boolean> | null | undefined,
  prev: Record<string, boolean> = {},
): Record<string, boolean> {
  return applyClass(node, value, prev)
}

// ============================================================================
// Child/Insert Binding (Dynamic Children)
// ============================================================================

function materializeArrayItems(
  values: FictNode[],
  createElementFn: CreateElementFn,
  ownerDocument: Document,
): Node[] {
  const fragment = ownerDocument.createDocumentFragment()
  for (const value of values) {
    if (isReactive(value)) {
      createChildBinding(fragment, value as () => FictNode, createElementFn)
    } else {
      for (const node of toNodeArray(createElementFn(value), ownerDocument)) {
        fragment.appendChild(node)
      }
    }
  }
  return Array.from(fragment.childNodes)
}

export function isPrimitiveChild(value: FictNode): boolean {
  return (
    value == null ||
    typeof value === 'string' ||
    typeof value === 'number' ||
    typeof value === 'bigint' ||
    typeof value === 'boolean'
  )
}

export function nodesBetween(start: Node, end: Node): Node[] {
  const nodes: Node[] = []
  for (let node = start.nextSibling; node && node !== end; node = node.nextSibling) {
    nodes.push(node)
  }
  return nodes
}

export function handleChildError(error: unknown, root: RootContext): void {
  let handled = false
  try {
    handled =
      (!isAsyncRejection(error) &&
        handleSuspend(error as Parameters<typeof handleSuspend>[0], root)) ||
      handleError(error, { source: 'renderChild' }, root)
    if (!handled) throw error
  } finally {
    // A boundary can replace the owning view synchronously. Its rejected
    // children must not replace the fallback again with a cleanup failure.
    // Handlers that keep the owner alive still receive normal cleanup errors.
    if (!handled || root.parent?.destroyed) root.rollingBack = true
  }
}

export function rollbackChildNodes(root: RootContext, nodes: Node[]): void {
  rollbackRootAfterFailure(root)
  tryRollback(removeNodes, nodes)
}

export function releaseChildNodes(root: RootContext | null, nodes: Node[]): void {
  try {
    if (root) destroyRoot(root)
  } finally {
    removeNodes(nodes)
  }
}

export function materializeChild(
  value: FictNode,
  create: CreateElementFn | undefined,
  owner: Document,
): Node | Node[] {
  if (isNodeLike(value, owner)) return value
  if (Array.isArray(value)) {
    if (value.every(item => isNodeLike(item, owner))) return value as Node[]
    if (create) return materializeArrayItems(value, create, owner)
  } else if (create) {
    return isReactive(value) ? materializeArrayItems([value], create, owner) : create(value)
  }
  return owner.createTextNode(String(value))
}

export function resolveReactiveNode(node: FictNode, ancestors?: Set<() => unknown>): FictNode {
  return isReactive(node)
    ? ancestors?.has(node)
      ? null
      : resolveReactiveNode(node() as FictNode, new Set(ancestors).add(node))
    : Array.isArray(node)
      ? node.map(child => resolveReactiveNode(child, ancestors))
      : node
}

/**
 * Create a reactive child binding that updates when the child value changes.
 * This is used for dynamic expressions like `{show && <Modal />}` or `{items.map(...)}`.
 *
 * @example
 * ```ts
 * // Reactive child (compiler output for {count})
 * createChildBinding(parent, () => $count(), createElement)
 *
 * // Reactive conditional (compiler output for {show && <Modal />})
 * createChildBinding(parent, () => $show() && jsx(Modal, {}), createElement)
 * ```
 */
export function createChildBinding(
  parent: ParentNode & Node,
  getValue: () => FictNode,
  createElementFn: CreateElementFn,
): BindingHandle {
  const ownerDocument = parent.ownerDocument ?? document
  let hydration = claimChildRange()
  const hydrationRepair = hydration ? null : getPendingHydrationRepairToken()
  const repairFragment = hydrationRepair ? ownerDocument.createDocumentFragment() : undefined
  const start =
    hydration?.start ??
    (createScopeHost && __fictIsSSR() ? ownerDocument.createComment('fict:child-start') : undefined)
  const marker = hydration?.end ?? ownerDocument.createComment('fict:child')
  if (!hydration) {
    const target = repairFragment ?? parent
    if (start) target.appendChild(start)
    target.appendChild(marker)
  }
  const hostRoot = getCurrentRoot()
  const reconciler = createVNodeReconciler(createElementFn, hostRoot, ownerDocument)
  let initializingHydration = !!hydration
  let disposed = false
  let activeRelease: Cleanup | undefined
  interface Preparation {
    root: RootContext
    plan?: VNodePlan | undefined
  }
  let prepared: Preparation | undefined
  const release = (work: Preparation) => {
    const plan = work.plan
    work.plan = undefined
    try {
      if (plan) reconciler.discard(plan)
    } finally {
      destroyRoot(work.root)
    }
  }
  const releasePrepared = () => {
    const work = prepared
    prepared = undefined
    if (work) release(work)
  }
  const releaseHydration = () => {
    if (!hydration) return
    let node = hydration.start.nextSibling
    while (node && node !== hydration.end) {
      const next = node.nextSibling
      node.parentNode?.removeChild(node)
      node = next
    }
    hydration = null
  }
  const prepare = (): Preparation => {
    releasePrepared()
    const root = createRootContext(hostRoot)
    configureRootForDOMParent(root, marker.parentNode ?? parent, ownerDocument)
    const work: Preparation = { root }
    prepared = work
    try {
      withRootContext(root, () => {
        const evaluate = () => {
          const value = resolveReactiveNode(getValue())
          if (disposed || isRootDisposed(hostRoot)) return
          work.plan = untrack(() => reconciler.prepare(value))
        }
        if (initializingHydration && hydration) {
          // Helpers may claim DOM during evaluation; keep evaluation and instance
          // preparation in one hydration cursor, without moving claimed nodes.
          hydrateRange(hydration.start.nextSibling, marker, ownerDocument, () =>
            hydrateFragment(ownerDocument, evaluate),
          )
        } else evaluate()
      })
      // Disposal can run synchronously from a getter, ref or component setup.
      if (disposed || isRootDisposed(hostRoot)) release(work)
      return work
    } catch (error) {
      if (prepared === work) prepared = undefined
      root.rollingBack = true
      tryRollback(release, work)
      throw error
    }
  }
  let dispose: Cleanup | undefined
  const cleanup = () => {
    if (disposed) return
    disposed = true
    try {
      dispose?.()
    } finally {
      try {
        releasePrepared()
      } finally {
        try {
          activeRelease?.()
        } finally {
          try {
            reconciler.dispose()
          } finally {
            releaseHydration()
            start?.parentNode?.removeChild(start)
            marker.parentNode?.removeChild(marker)
          }
        }
      }
    }
  }
  const restoreHydration = suppressHydrationClaimsForPendingRepair(hydrationRepair)
  try {
    dispose = createRenderBinding(prepare, work => {
      if (prepared === work) prepared = undefined
      if (disposed || !work.plan) {
        release(work)
        return
      }
      activeRelease?.()
      const hydrating = initializingHydration && !!hydration
      if (!hydrating) releaseHydration()
      hydration = null
      const plan = work.plan
      const releaseEvaluation = () => {
        if (activeRelease === releaseEvaluation) activeRelease = undefined
        release(work)
      }
      try {
        reconciler.commit(plan, marker, hydrating)
        work.plan = undefined
        if (!plan.blocks.length || disposed) {
          release(work)
          return
        }
        activeRelease = releaseEvaluation
        flushOnMount(work.root)
        return releaseEvaluation
      } catch (error) {
        // A cleanup or mount callback can throw after DOM commit. Current props
        // may still depend on memos created during preparation; retain their owner.
        if (plan.committed && plan.blocks.length && !disposed) {
          work.plan = undefined
          activeRelease = releaseEvaluation
        } else {
          work.root.rollingBack = true
          tryRollback(release, work)
        }
        throw error
      }
    })
    restoreHydration()
    if (repairFragment) finalizePendingHydrationRepair(hydrationRepair, repairFragment)
  } catch (error) {
    tryRollback(cleanup, undefined)
    throw error
  } finally {
    restoreHydration()
    initializingHydration = false
  }
  // Nested ranges can be replaced many times during one host lifetime.
  registerManagedEffectCleanup(cleanup)
  return { marker, dispose: cleanup }
}

// ============================================================================
// Event Delegation System
// ============================================================================

// Extend Element/Document type to support event delegation
declare global {
  interface Element {
    _$host?: Element
  }
  // eslint-disable-next-line @typescript-eslint/no-empty-object-type
  interface Document extends Record<string, unknown> {}
}

/**
 * Initialize event delegation for a set of event names.
 * Events will be handled at the document level and dispatched to the appropriate handlers.
 *
 * @param eventNames - Array of event names to delegate
 * @param doc - The document to attach handlers to (default: window.document)
 *
 * @example
 * ```ts
 * // Called automatically by the compiler for delegated events
 * delegateEvents(['click', 'input', 'keydown'])
 * ```
 */
export function delegateEvents(eventNames: string[], doc: Document = window.document): void {
  for (let i = 0, l = eventNames.length; i < l; i++) delegateEvent(eventNames[i]!, doc)
}

// Repeated rows can share the property name. Only cache built-in names,
// never arbitrary event strings or entries added to the public event set.
const delegatedKeys = /* @__PURE__ */ new Map<string, string>()

function delegatedKey(name: string): string {
  let key = delegatedKeys.get(name)
  if (!key) {
    key = `$$${name}`
    if ((DelegatedEventNames as readonly string[]).includes(name)) delegatedKeys.set(name, key)
  }
  return key
}

// Different runtime copies share the document's set of reserved names,
// but each copy has its own callback identity. Keep the Set protocol for
// older bundles and remember the actual callback for each installation.
type DocumentEvents = Set<string> & { listeners?: Map<string, EventListener> }

function delegateEvent(name: string, doc: Document): void {
  const events: DocumentEvents =
    (doc[$$EVENTS] as DocumentEvents) || (doc[$$EVENTS] = new Set<string>())
  if (events.has(name)) return
  // Reserve the name across reentrant registrations, but allow a failed
  // document listener to be retried by the next binding.
  events.add(name)
  const listeners = (events.listeners ??= new Map())
  listeners.set(name, globalEventHandler)
  try {
    doc.addEventListener(name, globalEventHandler)
  } catch (error) {
    events.delete(name)
    listeners.delete(name)
    throw error
  }
}

/**
 * Clear all delegated event handlers from a document.
 *
 * @param doc - The document to clear handlers from (default: window.document)
 */
export function clearDelegatedEvents(doc: Document = window.document): void {
  const e = doc[$$EVENTS] as DocumentEvents | undefined
  if (e) {
    for (const name of e.keys()) {
      doc.removeEventListener(name, e.listeners?.get(name) ?? globalEventHandler)
    }
    delete doc[$$EVENTS]
  }
}

function asEventElement(value: unknown): Element | null {
  const node = asEventNode(value)
  return node && (node.nodeType === 1 ? (node as Element) : (node as ChildNode).parentElement)
}

function retargetEvent(e: Event, value: EventTarget): void {
  Object.defineProperty(e, 'target', { configurable: true, value })
}

function restoreEventProperty(e: Event, key: string, previous?: PropertyDescriptor): void {
  if (previous) Object.defineProperty(e, key, previous)
  else Reflect.deleteProperty(e, key)
}

/**
 * Global event handler for delegated events.
 * Walks up the DOM tree to find and call handlers stored as $$eventName properties.
 */
function globalEventHandler(e: Event): void {
  let node = asEventElement(e.target)
  const key = delegatedKey(e.type)
  const dataKey = `${key}Data` as `$$${string}Data`
  const oriTarget = e.target
  const oriCurrentTarget = e.currentTarget
  const targetDescriptor = Object.getOwnPropertyDescriptor(e, 'target')
  const currentTargetDescriptor = Object.getOwnPropertyDescriptor(e, 'currentTarget')
  let lastHandled: Element | null = null

  // Handler for each node in the bubble path
  const handleNode = (): boolean => {
    if (!node) return false
    const handler = (node as unknown as Record<string, unknown>)[key] as
      | EventListener
      | EventHandlerTuple
      | undefined
    if (handler && !(node as HTMLButtonElement).disabled) {
      const rawData = (node as unknown as Record<string, unknown>)[dataKey]
      const hasData = rawData !== undefined
      const resolvedNodeData = hasData ? resolveEventData(rawData, e) : undefined
      // Wrap event handler calls in batch for synchronous flush & reduced microtasks
      batch(() => {
        if (typeof handler === 'function') {
          callEventHandler(handler, e, node, resolvedNodeData, false, false, hasData)
        } else if (Array.isArray(handler)) {
          invokeEventTuple(handler as EventHandlerTuple, e, node)
        }
      })
      if (e.cancelBubble) return false
    }
    // Handle shadow DOM host retargeting
    const shadowHost = (node as unknown as ShadowRoot).host
    if (
      shadowHost &&
      typeof shadowHost !== 'string' &&
      !(shadowHost as Element)._$host &&
      (() => {
        const targetNode = asEventNode(e.target)
        return targetNode ? node.contains(targetNode) : false
      })()
    ) {
      retargetEvent(e, shadowHost as EventTarget)
    }
    return true
  }

  // Walk up tree helper
  const walkUpTree = (): void => {
    while (handleNode() && node) {
      node = asEventElement(node._$host || node.parentNode || (node as unknown as ShadowRoot).host)
    }
  }

  // Simulate currentTarget
  Object.defineProperty(e, 'currentTarget', {
    configurable: true,
    get() {
      return node || oriCurrentTarget || asEventNode(oriTarget)?.ownerDocument || document
    },
  })

  try {
    // Use composedPath for shadow DOM support
    if (e.composedPath) {
      const path = e.composedPath()
      retargetEvent(e, path[0] as EventTarget)
      for (let i = 0; i < path.length - 2; i++) {
        const nextNode = asEventElement(path[i] as EventTarget)
        if (!nextNode || nextNode === lastHandled) continue
        node = nextNode
        if (!handleNode()) break
        lastHandled = node
        // Handle portal event bubbling
        if (node._$host) {
          node = node._$host
          walkUpTree()
          break
        }
        // Don't bubble above root of event delegation
        if (node.parentNode === oriCurrentTarget) {
          break
        }
      }
    } else {
      // Fallback for browsers without composedPath
      walkUpTree()
    }
  } finally {
    // Restore both descriptors instead of pinning retargeted values as own
    // properties. The native getters must remain authoritative if an Event is
    // dispatched again at a different target.
    restoreEventProperty(e, 'target', targetDescriptor)
    restoreEventProperty(e, 'currentTarget', currentTargetDescriptor)
  }
}

/**
 * Add an event listener to an element.
 * If the event is in DelegatedEvents, it uses event delegation for better performance.
 *
 * @param node - The element to add the listener to
 * @param name - The event name (lowercase)
 * @param handler - The event handler or [handler, data] tuple
 * @param delegate - Whether to use delegation (auto-detected based on event name)
 */
export function addEventListener(
  node: Element,
  name: string,
  handler: EventListenerOrEventListenerObject | EventHandlerTuple | null | undefined,
  delegate?: boolean,
  options?: boolean | AddEventListenerOptions,
): void {
  setEventListener(node, name, handler, !!delegate, options)
}

// Only native registrations need the native listener index. Publish its
// remover before entering the host, which may reenter cleanup synchronously.
let removeNative: typeof removeStoredEventListener | undefined

function setEventListener(
  node: Element,
  name: string,
  handler: EventListenerOrEventListenerObject | EventHandlerTuple | null | undefined,
  delegate: boolean,
  options?: boolean | AddEventListenerOptions,
): ListenerEvent | undefined {
  const owner = getCurrentRoot()
  // Read the Web IDL options once. The registration key and native listener
  // must agree even for getters, and removal only needs the original phase.
  if (!delegate && handler && options && typeof options === 'object') {
    const { capture, once, passive, signal } = options
    options = { capture: !!capture, once: !!once }
    if (passive !== undefined) options.passive = !!passive
    if (signal !== undefined) options.signal = signal
  }
  let entry: ListenerEvent | undefined
  if (delegate) {
    const key = delegatedKey(name)
    if (handler) {
      delegateEvent(name, resolveDelegationDocument(node, owner))
      entry = createEventEntry(name, handler, node, owner, key)
    }
    setDelegatedListener(node as DelegatedHost, key, entry)
  } else {
    const key = nativeEventFlags(options)
    if (!handler) {
      removeStoredEventListener(node, name, key)
      return
    }
    entry = createEventEntry(name, handler, node, owner, key)
    removeNative ??= removeStoredEventListener
    const listener = entry.invoke as Invoker
    listener[EVENT_CLEANUPS] = entry
    if (!installNativeListener(node, name, listener, key, options)) return
  }
  if (owner && entry) ownEventCleanup(owner, entry)
  return entry
}

// A fresh row target can hold the item and cleanup position directly.
// A numeric slot belongs to that target. A string is the delegated key
// after extraction or disposal, and a sealed target can keep a manual value.
const ROW_LISTENER = /* @__PURE__ */ Symbol('fict:row-listener')
const ROW_OWNER = /* @__PURE__ */ Symbol('fict:row-owner')
type RowTarget = DelegatedHost & {
  [ROW_OWNER]?: RootContext | undefined
  [EVENT_INPUT]?: unknown
  [ROW_LISTENER]?: string | number | { value: EventListener | undefined } | undefined
}

type InlineRow = RowTarget & {
  [EVENT_CLEANUPS]: SnapshotDescriptor
  [ROW_LISTENER]: number
  [disposeRegistration](): void
}

// Only a fresh target carries its own cleanup. On first extraction or
// replacement, swap the stack entry in place so a retained invoker has
// its own stable receiver even if the target gets a different listener.
function directEvent(host: RowTarget): OwnedEvent | undefined {
  const direct = host[EVENT_CLEANUPS]
  if (direct && typeof host[ROW_LISTENER] === 'number') {
    return (direct as SnapshotDescriptor).expand(host as InlineRow)
  }
  return direct as OwnedEvent | undefined
}

let frozenRows: WeakMap<RowTarget, SnapshotEvent> | undefined

function expandRow(this: SnapshotDescriptor, host: InlineRow): SnapshotEvent {
  const frozen = Object.isFrozen(host)
  const saved = frozen && frozenRows?.get(host)
  if (saved) return saved
  const root = host[ROW_OWNER]!
  const entry = snapshotEntry(this, host, root, host[EVENT_INPUT])
  // A read must still work after Object.freeze. Such a target cannot
  // accept a replacement, or release its own properties during teardown.
  if (frozen) {
    ;(frozenRows ??= new WeakMap()).set(host, entry)
    return entry
  }
  const stack = root.cleanups
  // Unrelated early stops may already have compacted this stack.
  const position = cleanupPosition(stack, host[ROW_LISTENER], host)
  if (position >= 0) {
    stack[position] = entry
    entry.index = position
  }
  const target: RowTarget = host
  target[EVENT_CLEANUPS] = entry
  target[ROW_LISTENER] = this.key
  host[EVENT_INPUT] = host[ROW_OWNER] = undefined
  return entry
}

function releaseRow(this: RowTarget): void {
  const descriptor = this[EVENT_CLEANUPS] as SnapshotDescriptor
  this[EVENT_CLEANUPS] = undefined
  this[ROW_LISTENER] = descriptor.key
  this[EVENT_INPUT] = this[ROW_OWNER] = undefined
  clearDelegatedSlot(this, descriptor.key, descriptor, true)
}

function readRowListener(this: RowTarget) {
  const slot = this[ROW_LISTENER]
  if (slot === undefined || typeof slot === 'object') return slot?.value
  const entry = directEvent(this)
  if (!entry || (typeof slot === 'string' && entry.key !== slot)) return
  if (entry.invoke === invokeListener) entry.invoke = invokeListener.bind(entry)
  return entry.invoke
}

// Only compiled snapshot events install this accessor. Ordinary delegated
// listeners can drop both the accessor and snapshot unlinking when bundled.
let rowListener: ReturnType<typeof createRowListener> | undefined
function createRowListener() {
  return {
    configurable: true,
    enumerable: true,
    get: readRowListener,
    set(this: RowTarget, value: EventListener | undefined) {
      // Replacing the property must not change the existing owner's slot.
      if (typeof this[ROW_LISTENER] === 'number') directEvent(this)
      const slot = this[ROW_LISTENER]
      if (typeof slot === 'string' && Object.getOwnPropertyDescriptor(this, slot)?.configurable) {
        Object.defineProperty(this, slot, { value, writable: true })
        this[ROW_LISTENER] = undefined
      } else {
        // A sealed target still supports assignments. Only non-configurable
        // properties can use side storage without outliving a deleted handler.
        this[ROW_LISTENER] = { value }
      }
    },
  }
}

function snapshotEntry(
  descriptor: SnapshotDescriptor,
  node: Element,
  rootRef: RootContext | undefined,
  item: unknown,
): SnapshotEvent {
  const entry: SnapshotEvent = Object.create(descriptor)
  entry.rootRef = rootRef
  entry.node = node
  entry[EVENT_INPUT] = item
  entry.index = -1
  return entry
}

// A compiled handler can be its own root cleanup. Its stack position
// permits early replacement without retaining a listener or receiver.
function unlinkIndexedListener(this: IndexedListener): void {
  const index = this.index
  if (index >= 0) {
    this.index = -1
    // A forward effect pass can be traversing this list during destruction.
    // Its normal drain will pop the revoked registration.
    const root = this.rootRef!
    if (!root.destroying) unregisterCleanup(root.cleanups, index, this)
  }
}

function releaseIndexedListener(this: IndexedListener): void {
  if (this.index < 0) return
  this.index = -1
  removeOwnedEvent(this)
}

function installDelegatedEntry(entry: IndexedListener): void {
  const { node, key, rootRef } = entry
  entry.invoke = invokeListener.bind(entry)
  setDelegatedListener(node as DelegatedHost, key, entry)
  if (rootRef) {
    entry.index = rootRef.cleanups.length
    registerRootCleanup(entry)
  }
}

/** @internal A compiler-created getter for a delegated event in a closed
 * template. Read it at dispatch time, preserving the ordinary listener slot
 * and the registration root without a reactive marker or a group drain. */
export function __fictTemplateEvent(
  node: Element,
  eventName: string,
  handler: () => EventListenerOrEventListenerObject | EventHandlerTuple | null | undefined,
): void {
  const rootRef = getCurrentRoot()
  const key = delegatedKey(eventName)
  delegateEvent(eventName, resolveDelegationDocument(node, rootRef))
  installDelegatedEntry({
    node,
    key,
    eventName,
    rootRef,
    handler,
    index: -1,
    invoke: invokeListener,
    unlink: unlinkIndexedListener,
    [disposeRegistration]: releaseIndexedListener,
  })
}

// The compiler hoists the callback. Its key, data property and shared
// methods can serve every row without keeping old callbacks alive.
// Reuse only the latest built-in name per callback. Extracted listeners
// and earlier registrations keep their own descriptor when it changes.
const snapshotDescriptors = /* @__PURE__ */ new WeakMap<object, SnapshotDescriptor>()

/** @internal Only a parameterless, void-returning delegated arrow
 * can be lowered here. Keep its snapshot on the registration so replacing
 * a listener never changes a previously extracted invoker. */
export function __fictRowEvent<T>(
  node: Element,
  eventName: string,
  handler: (item: T) => void,
  item: T,
): void {
  const rootRef = getCurrentRoot()
  let descriptor = snapshotDescriptors.get(handler)
  if (!descriptor || descriptor.eventName !== eventName) {
    const key = delegatedKey(eventName)
    descriptor = {
      eventName,
      key,
      data: key + 'Data',
      expand: expandRow,
      unlink: unlinkIndexedListener,
      handler: handler as EventListener,
      invoke: invokeListener,
      [disposeRegistration]: releaseIndexedListener,
    }
    if ((DelegatedEventNames as readonly string[]).includes(eventName)) {
      snapshotDescriptors.set(handler, descriptor)
    }
  }
  delegateEvent(eventName, resolveDelegationDocument(node, rootRef))
  const key = descriptor.key
  const host = node as RowTarget
  const data = descriptor.data
  if (
    rootRef &&
    !(EVENT_CLEANUPS in host) &&
    !(ROW_LISTENER in host) &&
    !(disposeRegistration in host) &&
    !(key in host) &&
    !(data in host) &&
    Object.isExtensible(host)
  ) {
    Object.defineProperty(host, key, (rowListener ??= createRowListener()))
    host[data] = undefined
    // No registration object or per-element function until the first read.
    const row = host as InlineRow
    row[EVENT_CLEANUPS] = descriptor
    row[ROW_OWNER] = rootRef
    row[EVENT_INPUT] = item
    row[ROW_LISTENER] = rootRef.cleanups.length
    row[disposeRegistration] = releaseRow
    registerRootCleanup(row)
    return
  }
  installDelegatedEntry(snapshotEntry(descriptor, node, rootRef, item))
}

// Most elements have just one owned listener. Store its registration next
// to the public handler instead of extending a fresh function per element.
// Additional names and unowned handlers keep their own registration.
function setDelegatedListener(
  node: DelegatedHost,
  key: string,
  entry: OwnedEvent | undefined,
): void {
  const direct = node[EVENT_CLEANUPS]?.key === key ? directEvent(node) : undefined
  const listener = node[key] as Invoker<OwnedEvent> | undefined
  const previous = direct?.key === key && direct.node === node ? direct : listener?.[EVENT_CLEANUPS]
  node[key] = entry?.invoke
  node[key + 'Data'] = undefined
  if (previous?.key === key && previous.node === node) {
    if (node[EVENT_CLEANUPS] === previous) node[EVENT_CLEANUPS] = undefined
    unlinkEvent(previous)
  }
  if (!entry) return
  // A custom setter can synchronously install a replacement.
  if (
    entry.rootRef &&
    !node[EVENT_CLEANUPS] &&
    Object.getOwnPropertyDescriptor(node, key)?.value === entry.invoke &&
    Object.isExtensible(node)
  ) {
    node[EVENT_CLEANUPS] = entry
  } else {
    ;(entry.invoke as Invoker<OwnedEvent>)[EVENT_CLEANUPS] = entry
  }
}

// Compiled listeners own separate stack entries. Adjacent ordinary listeners
// share a cleanup until the next unrelated root callback.
function unlinkEvent(entry: OwnedEvent): void {
  if (disposeRegistration in entry) return entry.unlink()
  if (entry.binding) entry.binding.current = undefined
  const { prev, next, rootRef } = entry
  entry.prev = entry.next = undefined
  if (prev) prev.next = next
  if (next) next.prev = prev
  else if (rootRef?.[EVENT_CLEANUPS] === entry) rootRef[EVENT_CLEANUPS] = prev
}

// Pop one event before running host hooks. A separator remains in the list
// even if either group becomes empty, preserving unrelated cleanup order.
function cleanupEventGroup(): void {
  const owner = getCurrentRoot()!
  const tail = owner[EVENT_CLEANUPS]
  if (!tail) return
  if (!Object.prototype.hasOwnProperty.call(tail, 'invoke')) {
    owner[EVENT_CLEANUPS] = tail.prev
    if (tail.prev) tail.prev.next = undefined
    return
  }
  const event = tail as ListenerEvent
  unlinkEvent(event)
  if (owner[EVENT_CLEANUPS]) owner.cleanups.push(cleanupEventGroup)
  removeOwnedEvent(event)
}

function removeOwnedEvent(entry: OwnedEvent): void {
  const { node, key } = entry
  if (typeof key === 'number') {
    removeNative!(node, entry.eventName, key, entry)
  } else {
    const host = node as RowTarget
    const direct = host[EVENT_CLEANUPS] === entry
    if (direct) host[EVENT_CLEANUPS] = undefined
    clearDelegatedSlot(host, key, entry, direct)
  }
}

function clearDelegatedSlot(
  host: RowTarget,
  key: string,
  entry: OwnedEvent | SnapshotDescriptor,
  direct: boolean,
): void {
  if (rowListener && direct && host[ROW_LISTENER] === key) {
    // A host can delete or redefine the listener behind the setter.
    if (Object.getOwnPropertyDescriptor(host, key)?.get === rowListener.get) {
      host[key + 'Data'] = undefined
      return
    }
    host[ROW_LISTENER] = undefined
  }
  if (host[key] !== entry.invoke) return
  host[key] = undefined
  host[key + 'Data'] = undefined
}

function ownEventCleanup(owner: RootContext, entry: ListenerEvent): void {
  let prev = owner[EVENT_CLEANUPS]
  const reuse = owner.cleanups[owner.cleanups.length - 1] === cleanupEventGroup
  if (prev && !reuse) {
    const boundary: EventSlot = { prev, next: entry }
    prev.next = boundary
    prev = boundary
  } else if (prev) prev.next = entry
  entry.prev = prev
  owner[EVENT_CLEANUPS] = entry
  if (!reuse) registerRootCleanup(cleanupEventGroup)
}

function assignEventListener(
  node: Element,
  name: string,
  handler: EventListenerOrEventListenerObject | EventHandlerTuple | null | undefined,
  delegate: boolean,
  options?: boolean | AddEventListenerOptions,
): void {
  if (!delegate && handler) {
    const current = nativeListenerSlot(node, name, nativeEventFlags(options))?.[EVENT_CLEANUPS]
    // A declarative once listener stays consumed until its handler or owner changes.
    if (current?.handler === handler && current.rootRef === getCurrentRoot()) return
  }
  addEventListener(node, name, handler, delegate, options)
}

function resolveDelegationDocument(node: Element, rootRef: RootContext | undefined): Document {
  const nodeDocument = node.ownerDocument ?? undefined
  if (rootRef?.ownerDocument && nodeDocument?.defaultView == null) {
    return rootRef.ownerDocument
  }
  return nodeDocument ?? rootRef?.ownerDocument ?? document
}

function installNativeListener(
  node: Element,
  name: string,
  listener: Invoker,
  flags: number,
  options?: boolean | AddEventListenerOptions,
): boolean {
  // Reserve the slot before either host method runs. A custom element
  // can replace or cancel this binding during removal or registration.
  const entry = listener[EVENT_CLEANUPS]
  const capture = !!(flags & NATIVE_CAPTURE)
  entry.next = null
  const previous = nativeListenerSlot(node, name, flags, listener)
  let adding = false
  try {
    if (previous) {
      detachNativeListener(node, name, previous, flags)
      if (entry.next !== null) return false
    }
    adding = true
    node.addEventListener(name, listener, options)
  } catch (error) {
    removeStoredEventListener(node, name, flags, entry)
    // A custom element can throw after forwarding to the native method.
    if (adding) {
      try {
        node.removeEventListener(name, listener, capture)
      } catch {
        // Preserve the original registration failure.
      }
    }
    throw error
  }
  if (entry.next !== null) {
    node.removeEventListener(name, listener, capture)
    return false
  }
  entry.next = undefined
  return true
}

const NATIVE_CAPTURE = 1
const NATIVE_PASSIVE = 2
const NATIVE_ONCE = 4

function nativeEventFlags(options?: boolean | AddEventListenerOptions): number {
  if (typeof options === 'boolean') return options ? NATIVE_CAPTURE : 0
  if (!options) return 0
  return (
    (options.capture ? NATIVE_CAPTURE : 0) |
    (options.passive ? NATIVE_PASSIVE : 0) |
    (options.once ? NATIVE_ONCE : 0)
  )
}

// Keep one listener directly on its host. Small sets can use a bounded
// scan instead of a Map per element. Larger sets need indexed lookup.
const MAX_INLINE_LISTENERS = 16

function indexNativeListener(table: NativeListenerIndex, listener: Invoker): void {
  const entry = listener[EVENT_CLEANUPS]
  const { key } = entry
  let events = table.get(key)
  if (!events) table.set(key, (events = new Map()))
  events.set(entry.eventName, listener)
}

function matchesListener(listener: Invoker, name: string, flags: number): boolean {
  const entry = listener[EVENT_CLEANUPS]
  return entry.key === flags && entry.eventName === name
}

// Return the current registration. An omitted next value only reads it,
// null removes it, and an invoker replaces it before host callbacks run.
function nativeListenerSlot(
  node: EventHost,
  name: string,
  flags: number,
  next?: Invoker | null,
  expected?: OwnedEvent,
): Invoker | undefined {
  const store = node[EVENT_LISTENER_CACHE]
  if (!store) {
    if (next) node[EVENT_LISTENER_CACHE] = next
    return
  }
  if (typeof store === 'function') {
    if (!matchesListener(store, name, flags)) {
      if (next) node[EVENT_LISTENER_CACHE] = [store, next]
      return
    }
    if (expected && store[EVENT_CLEANUPS] !== expected) return
    if (next !== undefined) node[EVENT_LISTENER_CACHE] = next ?? undefined
    return store
  }
  if (Array.isArray(store)) {
    for (let i = store.length - 1; i >= 0; i--) {
      const previous = store[i]!
      if (!matchesListener(previous, name, flags)) continue
      if (expected && previous[EVENT_CLEANUPS] !== expected) return
      if (next) store[i] = next
      else if (next === null) {
        // The DOM and root cleanup list own order, the cache only indexes.
        const last = store.pop()!
        if (i < store.length) store[i] = last
        if (store.length === 1) node[EVENT_LISTENER_CACHE] = store[0]
      }
      return previous
    }
    if (next) {
      store.push(next)
      if (store.length > MAX_INLINE_LISTENERS) {
        const table: NativeListenerIndex = new Map()
        for (const fn of store) indexNativeListener(table, fn)
        node[EVENT_LISTENER_CACHE] = table
      }
    }
    return
  }
  const events = store.get(flags)
  const previous = events?.get(name)
  if (expected && previous?.[EVENT_CLEANUPS] !== expected) return
  if (next) indexNativeListener(store, next)
  else if (next === null && events) {
    events.delete(name)
    if (!events.size) store.delete(flags)
    if (!store.size) node[EVENT_LISTENER_CACHE] = undefined
  }
  return previous
}

function removeStoredEventListener(
  node: EventHost,
  name: string,
  flags = 0,
  expected?: OwnedEvent,
): void {
  const listener = nativeListenerSlot(node, name, flags, null, expected)
  if (listener) detachNativeListener(node, name, listener, flags)
}

function detachNativeListener(node: Element, name: string, listener: Invoker, flags: number): void {
  const entry = listener[EVENT_CLEANUPS]
  // An unfinished registration removes its own listener on return, even
  // if the host has not added it yet. Ignore dispatch inside the hook.
  if (entry.next === null) {
    entry.handler = undefined
    entry.rootRef = undefined
    entry.next = undefined
    return
  }
  unlinkEvent(entry)
  node.removeEventListener(name, listener, !!(flags & NATIVE_CAPTURE))
}

function resolveEventData(value: unknown, event: Event): unknown {
  if (typeof value !== 'function') return value
  if (isReactive(value)) {
    return (value as () => unknown)()
  }
  try {
    const fn = value as (event?: Event) => unknown
    return fn.length > 0 ? fn(event) : fn()
  } catch {
    return (value as () => unknown)()
  }
}

function invokeEventTuple(tuple: EventHandlerTuple, event: Event, node: EventTarget | null): void {
  const handler = unwrap<EventListenerOrEventListenerObject>(tuple[0])
  const hasData = tuple.length > 1
  const data = hasData ? resolveEventData(tuple[1], event) : undefined
  const plain = tuple[2] === DelegatedMarker.DataOnlyPlain
  callEventHandler(
    handler,
    event,
    node,
    data,
    plain || tuple[2] === DelegatedMarker.DataOnly,
    plain,
    hasData,
  )
}

// The invoker and its cleanup share one record. Bound listeners always use
// the registration root, even when an event crosses a portal or document.
function createEventEntry(
  eventName: string,
  handler: EventListenerOrEventListenerObject | EventHandlerTuple | null | undefined,
  node: Element,
  rootRef: RootContext | undefined,
  key: string | number = '',
): ListenerEvent {
  const entry: ListenerEvent = {
    invoke: invokeListener,
    handler,
    rootRef,
    eventName,
    node,
    key,
    prev: undefined,
    next: undefined,
  }
  entry.invoke = invokeListener.bind(entry)
  return entry
}

function invokeListener(this: OwnedEvent, event: Event): void {
  // A different copy can own the document listener. Its batch does not
  // flush this graph. Match local bubbling without closing an outer batch
  // or changing the scheduling of native listeners and detached invokers.
  if (
    !getBatchDepth() &&
    typeof this.key === 'string' &&
    event?.eventPhase &&
    event.currentTarget === this.node
  ) {
    batch(() => withRootContext(this.rootRef, invokeInRoot, this, event))
    return
  }
  withRootContext(this.rootRef, invokeInRoot, this, event)
}

function invokeInRoot(entry: OwnedEvent, event: Event): void {
  runOutsideComponentRender(dispatchListener, entry, event)
}

function dispatchListener(entry: OwnedEvent, event: Event): void {
  const { node, rootRef } = entry
  try {
    if (EVENT_INPUT in entry) {
      const execute = entry.handler as (input: unknown) => void
      execute(entry[EVENT_INPUT])
      return
    }
    // A reactive handler can select either a callback or a data tuple.
    let current: ListenerEvent['handler']
    if (disposeRegistration in entry) {
      const read = entry.handler
      current = read()
    } else current = unwrap<ListenerEvent['handler']>(entry.handler)
    if (Array.isArray(current)) invokeEventTuple(current as EventHandlerTuple, event, node)
    else callEventHandler(current, event, node)
  } catch (err) {
    const eventName = entry.eventName
    if (!handleError(err, { source: 'event', eventName }, getEventErrorRoot(node) ?? rootRef)) {
      throw err
    }
  }
}

// ============================================================================
// Event Binding
// ============================================================================

// Intrinsic elements only need root ownership. Reserve the removable
// handle and its closure for callers that request a disposer via bindEvent.
export function setElementEvent(
  el: Element,
  eventName: string,
  handler: EventListenerOrEventListenerObject | null | undefined,
  options?: boolean | AddEventListenerOptions,
): ListenerEvent | undefined {
  if (!handler) return
  return setEventListener(
    el,
    eventName,
    handler,
    options == null && DelegatedEvents.has(eventName),
    options,
  )
}

/**
 * Bind an event listener to an element.
 * Uses event delegation for better performance when applicable.
 *
 * @example
 * ```ts
 * // Static event
 * bindEvent(button, 'click', handleClick)
 *
 * // Reactive event handler accessor
 * bindEvent(button, 'click', reactive(() => $handler()))
 *
 * // With modifiers
 * bindEvent(button, 'click', handler, { capture: true, passive: true, once: true })
 * ```
 */
export function bindEvent(
  el: Element,
  eventName: string,
  handler: EventListenerOrEventListenerObject | null | undefined,
  options?: boolean | AddEventListenerOptions,
): Cleanup {
  const entry = setElementEvent(el, eventName, handler, options)
  if (!entry || entry.rootRef?.destroyed) return () => {}

  // Release this handle on replacement or owner disposal, even when the
  // caller keeps the disposer. Never remove a newer listener for this key.
  const binding: { current: ListenerEvent | undefined } = { current: entry }
  entry.binding = binding
  return () => {
    const current = binding.current
    if (!current) return
    unlinkEvent(current)
    removeOwnedEvent(current)
  }
}

// ============================================================================
// Ref Binding
// ============================================================================

const refCounts = new WeakMap<Element, Map<unknown, number>>()

function changeRefCount(refs: Map<unknown, number>, ref: unknown, delta: number): number {
  const count = (refs.get(ref) ?? 0) + delta
  if (count > 0) refs.set(ref, count)
  else refs.delete(ref)
  return count
}

function applyRefValue(refValue: unknown, el: Element, attached: boolean): void {
  if (refValue == null) return
  let refs = refCounts.get(el)
  if (!refs) refCounts.set(el, (refs = new Map()))
  const count = changeRefCount(refs, refValue, attached ? 1 : -1)
  if (count !== (attached ? 1 : 0)) return
  const value = attached ? el : null
  try {
    runOutsideComponentRender(() => {
      if (typeof refValue === 'function') {
        ;(refValue as (el: Element | null) => void)(value)
      } else if (typeof refValue === 'object' && 'current' in refValue) {
        ;(refValue as { current: Element | null }).current = value
      }
    })
  } catch (error) {
    if (attached) changeRefCount(refs, refValue, -1)
    throw error
  }
}

function createRefAssignment(el: Element) {
  let currentRef: unknown
  let appliedRef: unknown

  const syncRef = (nextRef: unknown) => {
    if (nextRef === currentRef) return
    // Publish the pending assignment first so a detach callback can cancel
    // it by disposing the owner. Release only successfully attached refs.
    currentRef = nextRef
    const previous = appliedRef
    appliedRef = undefined
    applyRefValue(previous, el, false)
    if (nextRef == null) return

    const applyCurrentRef = () => {
      if (currentRef !== nextRef || appliedRef === nextRef) return
      applyRefValue(nextRef, el, true)
      // A callback or object setter may have synchronously unmounted us.
      if (currentRef === nextRef && appliedRef !== nextRef) appliedRef = nextRef
      else applyRefValue(nextRef, el, false)
    }
    if (!queueDeferredRefAssignment(applyCurrentRef)) applyCurrentRef()
  }

  return { clearCurrentRef: () => syncRef(undefined), syncRef }
}

/**
 * Bind a ref to an element.
 * Supports both callback refs and ref objects.
 *
 * @param el - The element to bind the ref to
 * @param ref - Either a callback function, a ref object, or a reactive getter
 * @returns Cleanup function
 *
 * @example
 * ```ts
 * // Callback ref
 * bindRef(el, (element) => { store.input = element })
 *
 * // Ref object
 * const inputRef = createRef()
 * bindRef(el, inputRef)
 *
 * // Reactive ref accessor
 * bindRef(el, reactive(() => props.ref))
 * ```
 */
export function bindRef(el: Element, ref: unknown, registerCleanup = true): Cleanup {
  if (ref == null) return () => {}

  const getRef = isReactive(ref) ? (ref as () => unknown) : () => ref
  const { clearCurrentRef, syncRef } = createRefAssignment(el)

  let disposeTracking: Cleanup | undefined
  if (isReactive(ref)) {
    disposeTracking = createRenderBinding(getRef, syncRef)
  } else {
    syncRef(getRef())
  }

  if (registerCleanup) {
    registerRootCleanup(clearCurrentRef)
  }

  return () => {
    disposeTracking?.()
    clearCurrentRef()
  }
}

function resolveAssignedRefValue(value: unknown): unknown {
  if (isReactive(value)) {
    return (value as () => unknown)()
  }
  return value
}

function createAssignedRefState(
  node: Element,
  owner: RootContext | undefined,
  initialValue: unknown,
): AssignedRefState {
  const valueSignal = signal<unknown>(initialValue)
  const { clearCurrentRef, syncRef } = createRefAssignment(node)
  const disposeTracking = createRenderBinding(
    () => resolveAssignedRefValue(valueSignal() as unknown),
    syncRef,
  )

  return {
    cleanup: () => {
      disposeTracking()
      clearCurrentRef()
    },
    owner,
    value: (next?: unknown) => {
      valueSignal(next)
      syncRef(resolveAssignedRefValue(next))
    },
  }
}

function updateAssignedRefBinding(node: Element, value: unknown): void {
  const host = node as {
    [REF_ASSIGN_CACHE]?: AssignedRefState
  }
  const owner = getCurrentRoot()
  let state = host[REF_ASSIGN_CACHE]

  if (state && (state.owner !== owner || (!owner && value == null))) {
    delete host[REF_ASSIGN_CACHE]
    state.cleanup()
    state = undefined
  }
  if (state) {
    state.value(value)
    return
  }
  if (value == null) return
  const binding = createAssignedRefState(node, owner, value)
  host[REF_ASSIGN_CACHE] = binding
  registerRootCleanup(() => {
    if (host[REF_ASSIGN_CACHE] === binding) {
      delete host[REF_ASSIGN_CACHE]
      binding.cleanup()
    }
  })
}

export function registerSpreadLayer(
  node: Element,
  layer: SpreadLayer,
  retainAttributes = false,
): SpreadState {
  const host = node as { [SPREAD_STATE_CACHE]?: SpreadState }
  const state: SpreadState = (host[SPREAD_STATE_CACHE] ??= {
    layers: [],
    prevProps: Object.create(null),
  })
  state.layers.push(layer)
  registerRootCleanup(() => {
    const index = state.layers.indexOf(layer)
    if (index < 0) return
    state.layers.splice(index, 1)
    // A detached VNode's attributes still participate in browser default actions.
    if (retainAttributes) {
      state.retained = Object.keys(layer.props).filter(key => {
        if (key.startsWith('attr:') || key.startsWith('bool:'))
          return node.hasAttribute(key.slice(5))
        if (key.startsWith('prop:')) key = key.slice(5)
        if (key === 'className' || key === 'classList') key = 'class'
        if (key === 'htmlFor') key = 'for'
        return node.hasAttribute(layer.namespace === true ? normalizeSVGAttributeName(key) : key)
      })
    } else applySpreadLayers(node, state)
    if (!state.layers.length) delete host[SPREAD_STATE_CACHE]
  })
  return state
}

function applySpreadLayers(node: Element, state: SpreadState): void {
  const props = Object.create(null) as Record<string, unknown>
  const owners = Object.create(null) as Record<string, RootContext | undefined>
  let namespace: boolean | 'mathml' = false
  for (const layer of state.layers) {
    if (layer.namespace === true) namespace = true
    else if (layer.namespace === 'mathml' && namespace === false) namespace = 'mathml'
    for (const prop of Object.keys(layer.props)) {
      if (layer.excludedProps?.has(prop) || (prop === 'children' && layer.skipChildren)) continue
      props[prop] = layer.props[prop]
      owners[prop] = layer.owner
    }
  }
  // After its VNode detaches, releasing an independent layer must leave the
  // effective navigation attributes available for the pending default action.
  for (const key of state.retained ?? []) {
    if (!(key in props)) delete state.prevProps[key]
  }
  assignProps(node, props, namespace, state.writeChildren, state.prevProps, true, undefined, owners)
}

export function updateSpreadLayer(
  node: Element,
  state: SpreadState,
  layer: SpreadLayer,
  props: Record<string, unknown>,
): void {
  for (const prop of Object.keys(props)) {
    const source = props[prop]
    if (!source || !prop.includes('Once') || !isStandardEventKey(prop)) continue
    const { name, options } = parseDOMEvent(prop)
    if (!options?.once) continue
    const previous = layer.props[prop] as (EventListener & { source: unknown }) | undefined
    if (previous?.source === source) {
      props[prop] = previous
    } else {
      let invoke: EventListener | undefined = createEventEntry(
        name,
        source as EventListener,
        node,
        layer.owner,
      ).invoke
      props[prop] = Object.assign(
        (event: Event) => {
          const listener = invoke
          invoke = undefined
          listener?.(event)
        },
        { source },
      )
    }
  }
  layer.props = props
  applySpreadLayers(node, state)
}

export function bindVNodeProps(
  node: Element,
  read: () => Record<string, unknown>,
  namespace: boolean | 'mathml',
): void {
  const layer: SpreadLayer = { props: {}, owner: getCurrentRoot(), namespace, skipChildren: true }
  const state = registerSpreadLayer(node, layer, true)
  createRenderBinding(read, next => {
    updateAssignedRefBinding(node, next.ref)
    updateSpreadLayer(node, state, layer, next)
  })
}

export function assignProps(
  node: Element,
  props: Record<string, unknown>,
  namespace: boolean | 'mathml',
  writeChildren: ChildWriter | undefined,
  prevProps: Record<string, unknown>,
  skipRef: boolean,
  excludedProps?: ReadonlySet<string>,
  owners?: Record<string, RootContext | undefined>,
): void {
  props = props || {}
  const write = (prop: string, value: unknown) => {
    if (excludedProps?.has(prop)) return
    if (prop === 'children') {
      if (writeChildren) {
        writeChildren(node, (value ?? null) as FictNode)
        prevProps.children = value
      }
    } else {
      prevProps[prop] = assignProp(node, prop, value, prevProps[prop], namespace, skipRef, props)
    }
  }
  let released = false
  for (const prop of Object.keys(prevProps)) {
    if (propertyIsEnumerable.call(props, prop) || excludedProps?.has(prop)) continue
    if ((prop === 'value' || prop === 'prop:value') && node.localName === 'textarea')
      released = true
    else if (prop === 'children') {
      writeChildren?.(node, undefined)
    } else write(prop, null)
    // Clearing a removed content property again would destroy the new range.
    delete prevProps[prop]
  }
  for (const prop of Object.keys(props)) {
    if (owners) withRootContext(owners[prop], () => write(prop, props[prop]))
    else write(prop, props[prop])
  }
  // Restore after applying any new default, before a child binding takes over.
  syncTextareaDefault(node, released, props)
}

/**
 * Assign a single prop to a node.
 */
function assignProp(
  node: Element,
  prop: string,
  value: unknown,
  prev: unknown,
  namespace: boolean | 'mathml',
  skipRef: boolean,
  props: Record<string, unknown>,
): unknown {
  const isSVG = namespace === true
  const isForeign = isSVG || namespace === 'mathml'
  // Style handling
  if (prop === 'style' || prop === 'prop:style') {
    return applyStyle(node as Element & { style: CSSStyleDeclaration }, value, prev)
  }

  // classList handling
  if (prop === 'classList') {
    return applyClass(node, value, prev)
  }

  // Class/className handling
  if (prop === 'class' || prop === 'className') {
    if (value == null) {
      node.removeAttribute('class')
    } else {
      setClass(node, value as string | Record<string, boolean>)
    }
    return value
  }

  if (prop === 'dangerouslySetInnerHTML') {
    if (value != null || prev !== undefined) setProp(node, prop, value)
    return value
  }

  // Ref handling
  if (prop === 'ref') {
    if (value === prev) return prev
    if (!skipRef) {
      updateAssignedRefBinding(node, value)
    }
    return value
  }

  // Event handling: on:eventname
  if (prop.slice(0, 3) === 'on:') {
    const eventName = prop.slice(3)
    const listener = value != null && typeof value !== 'string'
    if (!listener) removeStoredEventListener(node, eventName)
    writeDOMAttribute(node, prop, typeof value === 'string' ? value : null, false)
    if (listener) {
      assignEventListener(
        node,
        eventName,
        value as EventListenerOrEventListenerObject | EventHandlerTuple,
        false,
      )
    }
    return value
  }

  // Capture event handling: oncapture:eventname
  if (prop.slice(0, 10) === 'oncapture:') {
    const eventName = prop.slice(10)
    assignEventListener(
      node,
      eventName,
      value as EventListenerOrEventListenerObject | EventHandlerTuple | null | undefined,
      false,
      true,
    )
    return value
  }

  // Standard event handling: onClick, onInput, etc.
  if (isStandardEventKey(prop)) {
    const { name: eventName, options } = parseDOMEvent(prop)
    assignEventListener(
      node,
      eventName,
      value as EventListenerOrEventListenerObject | EventHandlerTuple | null | undefined,
      !options && DelegatedEvents.has(eventName),
      options,
    )
    return value
  }

  // Explicit attribute: attr:name
  if (prop.slice(0, 5) === 'attr:') {
    const attributeName = prop.slice(5)
    writeDOMAttribute(node, attributeName, attributeValue(attributeName, value), false)
    syncFormAttribute(node, attributeName)
    return value
  }

  // Explicit boolean attribute: bool:name
  if (prop.slice(0, 5) === 'bool:') {
    setBooleanAttribute(node, prop.slice(5), value)
    return value
  }

  // Explicit property: prop:name
  if (prop.slice(0, 5) === 'prop:') {
    setProperty(node, prop.slice(5), value)
    return value
  }

  if (isSVG) {
    prop = normalizeSVGAttributeName(prop)
  }

  // Check if custom element
  const isCE = !isForeign && (node.nodeName.includes('-') || 'is' in props)

  if (!isForeign) {
    const setter = reflectedAttributeSetter(node, prop)
    if (setter) {
      setter(node, prop, value)
      return value
    }
    const propName = ChildProperties.has(prop) ? prop : domPropertyName(prop)
    if (!propName && isCE) {
      setCustomElementProp(node, prop, value)
      return value
    }
    if (propName) {
      const target = node as unknown as Record<string, unknown>
      if (
        target[propName] === value &&
        !(
          propName === 'value' &&
          (isHTMLSelect(node) || node.localName === 'input' || node.localName === 'textarea')
        )
      )
        return value
      setProperty(node, propName, value)
      return value
    }
  }

  const attrName =
    (!isForeign || prop === 'htmlFor') && hasOwn.call(Aliases, prop) ? Aliases[prop]! : prop
  const namespaced = resolveNamespacedAttribute(attrName)
  writeDOMAttribute(node, attrName, attributeValue(attrName, value, !!namespaced), true, namespaced)
  if (!namespaced) syncFormAttribute(node, attrName)
  return value
}

/**
 * Convert kebab-case to camelCase for property names
 */
function toPropertyName(name: string): string {
  return name.replace(/-([a-z])/g, (_, w) => w.toUpperCase())
}

// ============================================================================
// Show/Hide Helper
// ==========================================================================

/**
 * Create a show/hide binding that uses CSS display instead of DOM manipulation.
 * More efficient than conditional when the content is expensive to create.
 *
 * @example
 * ```ts
 * createShow(container, () => $visible())
 * ```
 */
export function createShow(
  el: Element & { style: CSSStyleDeclaration },
  condition: () => boolean,
  displayValue?: string,
): void {
  const originalDisplay = displayValue ?? el.style.display
  createRenderBinding(condition, value => {
    el.style.display = value ? originalDisplay : 'none'
  })
}

// ============================================================================
// Portal
// ============================================================================

/**
 * Create a portal that renders content into a different DOM container.
 *
 * @example
 * ```ts
 * createPortal(
 *   () => jsx(Modal, { children: 'Hello' }),
 *   document.body
 * )
 * ```
 */
export function createPortal(children: () => FictNode, target: Element | string): BindingHandle
/** @internal Compatibility overload for compiler/runtime consumers. */
export function createPortal(
  container: ParentNode & Node,
  render: () => FictNode,
  createElementFn: CreateElementFn,
): BindingHandle
export function createPortal(
  childrenOrContainer: (() => FictNode) | (ParentNode & Node),
  targetOrRender: Element | string | (() => FictNode),
  createElementFn: CreateElementFn = createElement,
): BindingHandle {
  const publicSignature = typeof childrenOrContainer === 'function'
  const container = publicSignature
    ? typeof targetOrRender === 'string'
      ? (getCurrentRoot()?.ownerDocument ?? document).querySelector(targetOrRender)
      : (targetOrRender as Element)
    : childrenOrContainer
  const render = publicSignature ? childrenOrContainer : (targetOrRender as () => FictNode)
  if (!container) throw new Error(`[fict] Portal target not found: ${String(targetOrRender)}`)
  const create = createElementFn
  if (!create) throw new Error('[fict] Portal rendering requires the DOM runtime')
  // Capture the parent root BEFORE any effects run
  // This is needed because createRenderEffect will push/pop its own root context
  const parentRoot = getCurrentRoot()

  const markerOwnerDocument = container.ownerDocument ?? document
  const marker = markerOwnerDocument.createComment('fict:portal')
  container.appendChild(marker)

  let currentNodes: Node[] = []
  let currentRoot: RootContext | null = null
  let disposed = false
  const clearCurrentContent = () => {
    const root = currentRoot
    const nodes = currentNodes
    currentRoot = null
    currentNodes = []
    releaseChildNodes(root, nodes)
  }

  let stop: Cleanup | undefined
  const inactive = () => disposed || isRootDisposed(parentRoot)
  const portalDispose = () => {
    if (disposed) return
    disposed = true
    if (parentRoot?.destroyCallbacks && !isRootDisposed(parentRoot)) {
      const callbacks = parentRoot.destroyCallbacks
      const index = callbacks.indexOf(portalDispose)
      if (index >= 0) callbacks.splice(index, 1)
    }
    try {
      stop?.()
    } finally {
      try {
        clearCurrentContent()
      } finally {
        marker.parentNode?.removeChild(marker)
      }
    }
  }

  // Collect siblings without appending them to a temporary fragment. Existing
  // DOM belongs to its current parent until the portal starts inserting it.
  const prepare = (value: FictNode): Node[] => {
    if (publicSignature && Array.isArray(value) && !isHydratingActive()) {
      return value.flatMap(item =>
        item == null ||
        typeof item === 'boolean' ||
        (typeof item === 'function' && !isReactive(item))
          ? []
          : prepare(item),
      )
    }
    return toNodeArray(create(value), markerOwnerDocument)
  }

  // Initial refs and mounts run inside the transaction. The owner must be
  // able to cancel the remaining callbacks before the transaction returns.
  if (inactive()) portalDispose()
  else if (parentRoot) (parentRoot.destroyCallbacks ??= []).push(portalDispose)

  try {
    stop = createRenderTransaction(() => {
      if (inactive()) return
      const root = createRootContext(parentRoot)
      configureRootForDOMParent(root, marker.parentNode ?? container, markerOwnerDocument)
      const prev = pushRoot(root)
      deferRootRefAssignments(root)
      let nodes: Node[] = []
      let committed = false
      try {
        const output = render()
        if (inactive()) return
        const next = output == null || output === false ? [] : untrack(() => prepare(output))
        // Until the previous cleanup succeeds, rollback only owns the root.
        clearCurrentContent()
        if (inactive() || !marker.parentNode) return
        nodes = next
        nodes = insertNodesBefore(marker.parentNode, nodes, marker)
        if (inactive()) return
        currentNodes = nodes
        currentRoot = root
        committed = true
      } catch (err) {
        handleChildError(err, root)
      } finally {
        popRoot(prev)
        if (committed) {
          flushDeferredRefAssignments(root)
          flushOnMount(root)
        } else if (root.rollingBack) rollbackChildNodes(root, nodes)
        else releaseChildNodes(root, nodes)
      }
    })
  } catch (error) {
    tryRollback(portalDispose, undefined)
    throw error
  }

  return {
    marker,
    dispose: portalDispose,
  }
}

// DOM utility functions are imported from './node-ops' to avoid duplication
