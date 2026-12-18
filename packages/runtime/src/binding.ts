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
  $$EVENTS,
  Aliases,
  DelegatedEvents,
  UnitlessStyles,
  ChildProperties,
  normalizeSVGAttributeName,
  resolveNamespacedAttribute,
} from './constants'
import { DelegatedEventNames } from './delegated-events'
// Reference the hoisted renderer only at call time. An eager registration
// would keep the entire DOM runtime alive in state-only bundles.
import { createElement } from './dom'
import { isNodeLike } from './dom-guards'
import { assertValidDOMAttributeName } from './dom-names'
import { resolveParentRenderNamespace } from './dom-namespace'
import { createRenderBinding, createRenderTransaction, createTargetBinding } from './effect'
import { isPropGetter, isNonReactiveFn, isExplicitReactiveFn, reactive } from './function-markers'
import {
  HYDRATED_TEMPLATE_NODE,
  claimChildRange,
  claimConditionalRange,
  hydratedRangeFragment,
  hydrateFragment,
  claimText,
  getPendingHydrationRepairToken,
  suppressHydrationClaimsForPendingRepair,
  finalizePendingHydrationRepair,
  hydrateChildren,
  __fictIsHydrating,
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
import { toNodeArray, removeNodes, insertNodesBefore, takeHydratedInsertStart } from './node-ops'
import { runOutsideComponentRender } from './render-phase'
import { __fictIsSSR } from './resume-context'
import { batch } from './scheduler'
import {
  registerSelectDefaultSetter,
  registerSelectValueSetter,
  syncSelectValue,
} from './select-value'
import { computed, signal, untrack, isSignal, isComputed, isAsyncRejection } from './signal'
import type { Cleanup, FictNode, FictVNode } from './types'
import { createVNodeReconciler, type VNodePlan } from './vnode-reconcile'

const ATTR_CACHE = Symbol('fict:attr')
const PROP_CACHE = Symbol('fict:prop')
const STYLE_CACHE = Symbol('fict:style')
const CLASS_STATE_CACHE = Symbol('fict:class-state')
const EVENT_LISTENER_CACHE = Symbol('fict:event-listener-cache')
const REF_ASSIGN_CACHE = Symbol('fict:ref-assign-cache')
const CHILDREN_BINDING_CACHE = Symbol('fict:children-binding-cache')
const SPREAD_STATE_CACHE = Symbol('fict:spread-state-cache')
const EVENT_ERROR_ROOTS = new WeakMap<EventTarget, RootContext>()
const EVENT_CLEANUPS = Symbol('fict:event-cleanups')

// The first entry marks a new cleanup group. Only cancellation of the
// final entry of a still-registered group needs a separate placeholder.
interface EventSlot {
  prev: EventSlot | undefined
  next: EventSlot | undefined
  /** null during native installation, undefined if unowned or detached. */
  first: boolean | 'empty' | null | undefined
}

interface OwnedEvent extends EventSlot {
  binding?: { current: OwnedEvent | undefined }
  handler: EventListenerOrEventListenerObject | EventHandlerTuple | null | undefined
  rootRef: RootContext | undefined
  eventName: string
  node: Element
  /** Delegated property name or native option flags. */
  key: string | number
}
type EventOwner = RootContext & { [EVENT_CLEANUPS]?: EventSlot | undefined }
type Invoker = EventListener & { [EVENT_CLEANUPS]: OwnedEvent }

const DELEGATED_DATA_ONLY_MARKER = '__fictDataOnly'
const DELEGATED_DATA_PLAIN_MARKER = '__fictDataOnlyPlain'

function configureRootForDOMParent(
  root: RootContext,
  parent: Node | null | undefined,
  fallbackOwner: Document,
): void {
  root.ownerDocument = resolveParentOwnerDocument(parent, root.ownerDocument ?? fallbackOwner)
  root.renderNamespace = resolveParentRenderNamespace(parent, root.renderNamespace)
}

function isRootDisposed(root: RootContext | undefined): boolean {
  return root?.destroying === true || root?.destroyed === true
}

function rollbackRootAfterFailure(root: RootContext): void {
  try {
    destroyRoot(root)
  } catch (cleanupError) {
    if (typeof console !== 'undefined' && typeof console.error === 'function') {
      console.error('[fict] Failed to roll back a rejected DOM render.', cleanupError)
    }
  }
}

type EventHandlerTuple = [EventListenerOrEventListenerObject, unknown, string?]

// Group large sets by the three option bits. Each bucket can reuse the
// original event name, including user-defined names, without encoding it.
type NativeListenerIndex = Map<OwnedEvent['key'], Map<string, Invoker>>
type EventHost = Element & {
  [EVENT_LISTENER_CACHE]?: Invoker | Invoker[] | NativeListenerIndex | undefined
}

interface ChildrenBindingState {
  cleanup: Cleanup
  value: (next: FictNode) => void
  owner: RootContext | undefined
}

interface AssignedRefState {
  cleanup: Cleanup
  owner: RootContext | undefined
  value: (next: unknown) => void
}

interface SpreadLayer {
  owner: RootContext | undefined
  props: Record<string, unknown>
  excludedProps?: ReadonlySet<string> | undefined
  namespace: boolean | 'mathml'
  skipChildren: boolean
}

interface SpreadState {
  // Only spread() layers may assign children. Keep the writer through removal
  // of their last layer so it can still release the previous child range.
  writeChildren?: typeof updateChildrenBinding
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
const propertyAliases = new Map(
  ['defaultChecked', 'defaultSelected', 'defaultMuted', 'preservesPitch', 'readOnly'].map(key => [
    key.toLowerCase(),
    key,
  ]),
)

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
const propertyIsEnumerable = Object.prototype.propertyIsEnumerable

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

/**
 * Stricter reactive check that only considers explicitly marked values.
 * Used in DOM/event paths where regular callbacks must not be treated as
 * reactive getters.
 *
 * Only returns true for:
 * - Signal accessors (created by createSignal)
 * - Computed accessors (created by createMemo)
 * - Prop getters (marked by __fictProp)
 * - Explicitly marked getters (reactive(...))
 */
export function isStrictlyReactive(value: unknown): value is () => unknown {
  return isReactive(value)
}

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
    createTargetBinding(value as () => unknown, text, setText)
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
export function bindText(textNode: Text, getValue: () => unknown): Cleanup {
  return createTargetBinding(getValue, textNode, setText)
}

/**
 * Bind a reactive value to an element's textContent.
 * Used for raw-text/RCDATA elements where parser comment slots become text.
 */
export function bindTextContent(el: Element, getValue: () => unknown): Cleanup {
  return createTargetBinding(getValue, el, setTextContent)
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

function syncTextareaDefault(el: Element, release = false, props?: Record<string, unknown>): void {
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
export function bindAttribute(el: Element, key: string, getValue: () => unknown): Cleanup {
  return createRenderBinding(getValue, next => setAttr(el, key, next))
}

/**
 * Bind a reactive value to an explicitly boolean attribute.
 */
export function bindBooleanAttribute(el: Element, key: string, getValue: () => unknown): Cleanup {
  return createRenderBinding(getValue, next => setBooleanAttribute(el, key, next))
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

/**
 * Patch attribute value with per-node, per-attribute cache.
 */
export function setAttr(el: Element, key: string, value: unknown): void {
  const namespaced = resolveNamespacedAttribute(key)
  const cacheTarget = el as unknown as Record<PropertyKey, unknown>
  const attrCache =
    (cacheTarget[ATTR_CACHE] as Record<string, unknown> | undefined) ??
    (cacheTarget[ATTR_CACHE] = Object.create(null))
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

interface TextProperty {
  el: Element
  previous: string | null | undefined | false
}

function writeTextProperty(state: TextProperty, value: unknown): void {
  const { el, previous } = state
  const next = value == null ? '' : value
  if (previous !== false && previous === value && el.textContent === next) return
  el.textContent = next as string
  // Option text supplies its value when the value attribute is absent.
  syncSelectValue(el)
  // Only string and nullish inputs can match the live text. Coercible
  // objects may change between reads and can retain arbitrary graphs.
  state.previous = value == null || typeof value === 'string' ? value : false
}

/**
 * Bind a reactive value to an element's property.
 */
export function bindProperty(el: Element, key: string, getValue: () => unknown): Cleanup {
  if (key === 'textContent') {
    // A fixed property needs no per-element property dictionary. Keep property
    // coercion (including booleans/objects) distinct from JSX text formatting,
    // and check the live DOM so an external mutation is repaired on the next run.
    return createTargetBinding<unknown, TextProperty>(
      getValue,
      { el, previous: undefined },
      writeTextProperty,
    )
  }
  return createRenderBinding(getValue, next => setProp(el, key, next))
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

export function bindCustomElementProp(el: Element, key: string, getValue: () => unknown): Cleanup {
  return createRenderBinding(getValue, next => setCustomElementProp(el, key, next))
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
  if (__fictIsSSR() && el.namespaceURI === 'http://www.w3.org/1999/xhtml') {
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
): Cleanup {
  return createTargetBinding(getValue, el, setStyle)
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
    const unitless =
      cssProperty.startsWith('--') ||
      isUnitlessStyleProperty(prop) ||
      isUnitlessStyleProperty(cssProperty)
    el.style.setProperty(cssProperty, typeof v === 'number' && !unitless ? `${v}px` : String(v))
  }
  return styles
}

const isUnitlessStyleProperty = (prop: string): boolean => UnitlessStyles.has(prop)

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
): Cleanup {
  return createTargetBinding(getValue, el, setClass)
}

/**
 * Patch class value using per-node cached class state.
 */
export function setClass(
  el: Element,
  value: string | Record<string, boolean> | null | undefined,
): void {
  // A string replaces every class. Only object values need a set of
  // previously applied keys, independent of the caller's mutable input.
  const cache = el as Element & { [CLASS_STATE_CACHE]?: string | Record<string, boolean> }
  const prev = cache[CLASS_STATE_CACHE]
  if (typeof value === 'string') {
    if (prev === value && getClassString(el) === value) return
    setClassString(el, value)
    cache[CLASS_STATE_CACHE] = value
  } else {
    if (typeof prev === 'string') setClassString(el, '')
    cache[CLASS_STATE_CACHE] = applyClass(el, value, prev)
  }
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

function isPrimitiveChild(value: FictNode): boolean {
  return (
    value == null ||
    typeof value === 'string' ||
    typeof value === 'number' ||
    typeof value === 'bigint' ||
    typeof value === 'boolean'
  )
}

function nodesBetween(start: Node, end: Node): Node[] {
  const nodes: Node[] = []
  for (let node = start.nextSibling; node && node !== end; node = node.nextSibling) {
    nodes.push(node)
  }
  return nodes
}

function releaseChildNodes(root: RootContext | null, nodes: Node[]): void {
  try {
    if (root) destroyRoot(root)
  } finally {
    removeNodes(nodes)
  }
}

function materializeChild(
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

function resolveReactiveNode(node: FictNode, ancestors?: Set<() => unknown>): FictNode {
  return isReactive(node)
    ? ancestors?.has(node)
      ? null
      : resolveReactiveNode(node() as FictNode, new Set(ancestors).add(node))
    : Array.isArray(node)
      ? node.map(child => resolveReactiveNode(child, ancestors))
      : node
}

function containsKeyedVNode(node: FictNode): boolean {
  return Array.isArray(node)
    ? node.some(containsKeyedVNode)
    : node != null && typeof node === 'object' && 'type' in node && node.key !== undefined
}

/**
 * Insert reactive content into a parent element.
 * This is a simpler API than createChildBinding for basic cases.
 *
 * @param parent - The parent element to insert into
 * @param getValue - Function that returns the value to render
 * @param markerOrCreateElement - Optional marker node to insert before, or createElementFn
 * @param createElementFn - Optional function to create DOM elements (when marker is provided)
 */
export function insert(
  parent: ParentNode & Node,
  getValue: () => FictNode,
  markerOrCreateElement?: Node | CreateElementFn,
  createElementFn?: CreateElementFn,
): Cleanup {
  const hostRoot = getCurrentRoot()
  const parentOwnerDocument = parent.ownerDocument ?? document
  let marker: Node
  let ownsMarker = false
  let createFn: CreateElementFn | undefined = createElementFn

  if (isNodeLike(markerOrCreateElement, parentOwnerDocument)) {
    marker = markerOrCreateElement
    createFn = createElementFn
  } else {
    marker = parentOwnerDocument.createComment('fict:insert')
    parent.appendChild(marker)
    createFn = markerOrCreateElement as CreateElementFn | undefined
    ownsMarker = true
  }
  const markerOwnerDocument = marker.ownerDocument ?? parentOwnerDocument

  let currentNodes: Node[] = []
  let currentText: Text | null = null
  let currentRoot: RootContext | null = null
  let keyed: ReturnType<typeof createVNodeReconciler> | undefined
  let initialHydrating = __fictIsHydrating()
  let disposed = false

  const expectedMarker = (marker as Node & { [HYDRATED_TEMPLATE_NODE]?: Node })[
    HYDRATED_TEMPLATE_NODE
  ]
  const expectedPreviousSibling = expectedMarker?.previousSibling
  const hydratedPreviousSibling = marker.previousSibling
  if (
    __fictIsHydrating() &&
    !ownsMarker &&
    expectedMarker?.nodeType === 8 &&
    hydratedPreviousSibling?.nodeType === 3
  ) {
    const expectedStaticPrefix =
      expectedPreviousSibling?.nodeType === 3 ? (expectedPreviousSibling as Text).data : ''
    const hydratedText = hydratedPreviousSibling as Text
    if (hydratedText.data.startsWith(expectedStaticPrefix)) {
      if (expectedStaticPrefix.length === 0) {
        currentText = hydratedText
        currentNodes = [currentText]
      } else {
        const dynamicText = hydratedText.data.slice(expectedStaticPrefix.length)
        // A nullish, boolean or empty value rendered no text on the server. Only
        // split off a node when the server merged dynamic text into the prefix.
        if (dynamicText.length > 0) {
          hydratedText.data = expectedStaticPrefix
          currentText = markerOwnerDocument.createTextNode(dynamicText)
          marker.parentNode?.insertBefore(currentText, marker)
          currentNodes = [currentText]
        }
      }
    }
  }

  const readValue = (): FictNode => {
    const value = getValue()
    return Array.isArray(value) ? resolveReactiveNode(value) : value
  }

  const clearCurrentNodes = (keepKeys = false) => {
    const root = currentRoot
    const nodes = currentNodes
    currentRoot = null
    currentNodes = []
    try {
      if (!keepKeys && keyed) {
        const previous = keyed
        keyed = undefined
        previous.dispose()
      }
    } finally {
      releaseChildNodes(root, nodes)
    }
  }

  // An arbitrary JavaScript collection can produce keyed VNodes even when the
  // compiler cannot specialize its mapping operation. Keep their instances
  // under the insertion owner across successive evaluation roots.
  const reconcileKeys = (value: FictNode, root: RootContext, hydrating: boolean): boolean => {
    if (!createFn || !Array.isArray(value) || !containsKeyedVNode(value)) return false
    keyed ??= createVNodeReconciler(createFn, hostRoot, markerOwnerDocument)
    const reconciler = keyed
    const plan = untrack(() => reconciler.prepare(value))
    try {
      clearCurrentNodes(true)
      if (disposed || isRootDisposed(root)) {
        destroyRoot(root)
        return true
      }
      currentRoot = root
      currentText = null
      untrack(() => reconciler.commit(plan, marker, hydrating))
      return true
    } finally {
      reconciler.discard(plan)
    }
  }

  const setTextNode = (textValue: string, shouldInsert: boolean, parentNode: ParentNode & Node) => {
    if (!currentText) {
      currentText = (parentNode.ownerDocument ?? markerOwnerDocument).createTextNode(textValue)
    } else if (currentText.data !== textValue) {
      currentText.data = textValue
      syncSelectValue(currentText)
    }

    if (!shouldInsert) {
      clearCurrentNodes()
      return
    }

    if (currentNodes.length === 1 && currentNodes[0] === currentText) {
      return
    }

    clearCurrentNodes()
    const insertedNodes = insertNodesBefore(parentNode, [currentText], marker)
    currentText = (insertedNodes[0] as Text | undefined) ?? currentText
    currentNodes = insertedNodes
  }

  const hydrateInitialContent = (start: Node, root: RootContext): void => {
    const prev = pushRoot(root)
    let primitive = false
    let reconciled = false
    let committed = false
    try {
      const fragment = hydrateRange(start, marker, markerOwnerDocument, () =>
        hydrateFragment(markerOwnerDocument, () => {
          // A helper or children getter can itself create template nodes, so
          // evaluation must run inside the same range as materialization.
          const value = readValue()
          primitive = isPrimitiveChild(value)
          if (primitive) {
            if (value != null && typeof value !== 'boolean') {
              const text = String(value)
              claimText(text, () => markerOwnerDocument.createTextNode(text))
            }
          } else if (reconcileKeys(value, root, true)) {
            reconciled = true
          } else if (createFn) {
            // The DOM array path preserves live hydration nodes and gives
            // reactive functions their own child binding without reparenting.
            untrack(() => createFn!(isReactive(value) ? [value] : value))
          }
        }),
      )
      currentNodes = reconciled ? [] : toNodeArray(fragment, markerOwnerDocument)
      currentText =
        primitive && currentNodes.length === 1 && currentNodes[0]?.nodeType === 3
          ? (currentNodes[0] as Text)
          : null
      currentRoot = primitive ? null : root
      initialHydrating = false
      if (primitive) destroyRoot(root)
      committed = !primitive
    } catch (error) {
      rollbackRootAfterFailure(root)
      throw error
    } finally {
      popRoot(prev)
      if (committed) flushOnMount(root)
    }
  }

  let dispose: Cleanup
  try {
    dispose = createRenderTransaction(() => {
      if (disposed || isRootDisposed(hostRoot)) return
      const parentNode = marker.parentNode as (ParentNode & Node) | null
      const root = createRootContext(hostRoot)
      configureRootForDOMParent(root, parentNode ?? parent, markerOwnerDocument)
      const hydrationStart = takeHydratedInsertStart(marker)
      if (isHydratingActive() && initialHydrating && hydrationStart && createFn) {
        hydrateInitialContent(currentText ?? hydrationStart, root)
        return
      }
      const evaluationRoot = pushRoot(root)
      let value: FictNode
      try {
        value = readValue()
      } catch (error) {
        rollbackRootAfterFailure(root)
        throw error
      } finally {
        popRoot(evaluationRoot)
      }
      if (disposed || isRootDisposed(root) || isRootDisposed(hostRoot)) {
        destroyRoot(root)
        return
      }
      if (isPrimitiveChild(value)) {
        destroyRoot(root)
        if (currentRoot) clearCurrentNodes()
        if (!parentNode) {
          clearCurrentNodes()
          return
        }
        const textValue = value == null || typeof value === 'boolean' ? '' : String(value)
        const shouldInsert = value != null && typeof value !== 'boolean'
        setTextNode(textValue, shouldInsert, parentNode)
        initialHydrating = false
        return
      }

      try {
        if (
          Array.isArray(value) &&
          withRootContext(root, () => reconcileKeys(value, root, false))
        ) {
          initialHydrating = false
          flushOnMount(root)
          return
        }
        clearCurrentNodes()
      } catch (error) {
        if (currentRoot !== root) rollbackRootAfterFailure(root)
        throw error
      }
      if (disposed || isRootDisposed(root) || isRootDisposed(hostRoot)) {
        destroyRoot(root)
        return
      }

      const prev = pushRoot(root)
      let nodes: Node[] = []
      let committed = false
      let released = false
      const release = () => {
        if (released) return
        released = true
        if (currentRoot === root) currentRoot = null
        if (currentNodes === nodes) currentNodes = []
        releaseChildNodes(root, nodes)
      }
      try {
        const ownerDocument = root.ownerDocument ?? markerOwnerDocument
        const hydrationScopeHost =
          isHydratingActive() &&
          initialHydrating &&
          value !== null &&
          typeof value === 'object' &&
          !Array.isArray(value) &&
          typeof (value as FictVNode).type === 'function' &&
          marker.previousSibling?.nodeType === 1 &&
          (marker.previousSibling as Element).localName.toLowerCase() === 'fict-host' &&
          (marker.previousSibling as Element).hasAttribute('data-fict-host')
            ? marker.previousSibling
            : null
        const createValue = () => materializeChild(value, createFn, ownerDocument)

        let newNode: Node | Node[]
        if (hydrationScopeHost && parentNode) {
          newNode = hydrateRange(
            hydrationScopeHost,
            marker,
            parentNode.ownerDocument ?? markerOwnerDocument,
            () => untrack(createValue),
          )
        } else {
          newNode = untrack(createValue)
        }

        nodes = toNodeArray(newNode, ownerDocument)
        if (disposed || isRootDisposed(root) || isRootDisposed(hostRoot)) {
          release()
          return
        }
        if (root.suspended && !root.graphSuspended) {
          initialHydrating = false
          release()
          return
        }
        if (parentNode && !hydrationScopeHost) {
          nodes = insertNodesBefore(parentNode, nodes, marker)
        }
        if (disposed || isRootDisposed(root) || isRootDisposed(hostRoot)) {
          release()
          return
        }
        currentRoot = root
        currentNodes = nodes
        initialHydrating = false
        committed = true
      } catch (err) {
        initialHydrating = false
        if (!isAsyncRejection(err) && handleSuspend(err as any, root)) {
          release()
          return
        }
        if (handleError(err, { source: 'renderChild' }, root)) {
          release()
          return
        }
        release()
        throw err
      } finally {
        popRoot(prev)
        if (committed) {
          flushOnMount(root)
        } else {
          release()
        }
      }
    })
  } catch (error) {
    try {
      clearCurrentNodes()
    } finally {
      if (ownsMarker) marker.parentNode?.removeChild(marker)
    }
    throw error
  }

  const cleanup = () => {
    if (disposed) return
    disposed = true
    try {
      dispose()
    } finally {
      try {
        clearCurrentNodes()
      } finally {
        if (ownsMarker) {
          marker.parentNode?.removeChild(marker)
        }
      }
    }
  }
  registerRootCleanup(cleanup)
  return cleanup
}

/**
 * Insert reactive content between two marker comments.
 * Supports hydration by claiming existing nodes between markers.
 */
export function insertBetween(
  start: Comment,
  end: Comment,
  getValue: () => FictNode,
  createElementFn?: CreateElementFn,
): Cleanup {
  const hostRoot = getCurrentRoot()
  const markerOwnerDocument = start.ownerDocument ?? end.ownerDocument ?? document
  let currentNodes: Node[] = []
  let currentText: Text | null = null
  let currentRoot: RootContext | null = null
  let initialHydrating = __fictIsHydrating()
  let disposed = false

  const collectBetween = () => nodesBetween(start, end)

  const clearCurrentNodes = () => {
    const root = currentRoot
    const nodes = currentNodes
    currentRoot = null
    currentNodes = []
    releaseChildNodes(root, nodes)
  }

  const setTextNode = (textValue: string, shouldInsert: boolean) => {
    const parentNode = start.parentNode as (ParentNode & Node) | null
    if (!currentText) {
      currentText = (parentNode?.ownerDocument ?? markerOwnerDocument).createTextNode(textValue)
    } else if (currentText.data !== textValue) {
      currentText.data = textValue
      syncSelectValue(currentText)
    }

    if (!shouldInsert) {
      clearCurrentNodes()
      return
    }

    if (currentNodes.length === 1 && currentNodes[0] === currentText) {
      return
    }

    clearCurrentNodes()
    if (parentNode) {
      const insertedNodes = insertNodesBefore(parentNode, [currentText], end)
      currentText = (insertedNodes[0] as Text | undefined) ?? currentText
      currentNodes = insertedNodes
    }
  }

  let dispose: Cleanup
  try {
    dispose = createRenderTransaction(() => {
      if (disposed || isRootDisposed(hostRoot)) return
      const parentNode = start.parentNode as (ParentNode & Node) | null
      const root = createRootContext(hostRoot)
      configureRootForDOMParent(root, parentNode, markerOwnerDocument)
      const evaluationRoot = pushRoot(root)
      let value: FictNode
      try {
        value = getValue()
      } catch (error) {
        rollbackRootAfterFailure(root)
        if (initialHydrating) {
          currentNodes = collectBetween()
          initialHydrating = false
        }
        throw error
      } finally {
        popRoot(evaluationRoot)
      }
      if (disposed || isRootDisposed(root) || isRootDisposed(hostRoot)) {
        destroyRoot(root)
        return
      }
      if (isPrimitiveChild(value)) {
        destroyRoot(root)
        if (isHydratingActive() && initialHydrating && parentNode) {
          const existing = collectBetween()
          if (existing.length > 0) {
            currentNodes = existing
            const only = existing.length === 1 ? existing[0] : null
            currentText = only && only.nodeType === 3 ? (only as Text) : null
          }
        }
        if (currentRoot) clearCurrentNodes()
        if (!parentNode) {
          clearCurrentNodes()
          return
        }
        const textValue = value == null || typeof value === 'boolean' ? '' : String(value)
        const shouldInsert = value != null && typeof value !== 'boolean'
        setTextNode(textValue, shouldInsert)
        initialHydrating = false
        return
      }

      try {
        clearCurrentNodes()
      } catch (error) {
        rollbackRootAfterFailure(root)
        throw error
      }
      if (disposed || isRootDisposed(root) || isRootDisposed(hostRoot)) {
        destroyRoot(root)
        return
      }

      const prev = pushRoot(root)
      let nodes: Node[]
      let ownedNodes: Node[] = []
      let committed = false
      let released = false
      const release = () => {
        if (released) return
        released = true
        if (currentRoot === root) currentRoot = null
        if (currentNodes === ownedNodes) currentNodes = []
        releaseChildNodes(root, ownedNodes)
      }
      try {
        let newNode: Node | Node[] = undefined as unknown as Node | Node[]
        const ownerDocument = parentNode?.ownerDocument ?? markerOwnerDocument
        const createValue = () => materializeChild(value, createElementFn, ownerDocument)

        if (isHydratingActive() && initialHydrating && parentNode) {
          hydrateRange(
            start.nextSibling,
            end,
            parentNode.ownerDocument ?? markerOwnerDocument,
            () => {
              newNode = untrack(createValue)
            },
          )
        } else {
          newNode = untrack(createValue)
        }

        nodes = toNodeArray(newNode, ownerDocument)
        if (disposed || isRootDisposed(root) || isRootDisposed(hostRoot)) {
          release()
          return
        }
        ownedNodes = nodes
        if (root.suspended && !root.graphSuspended) {
          if (initialHydrating) {
            currentNodes = collectBetween()
            ownedNodes = []
            initialHydrating = false
          }
          release()
          return
        }
        if (parentNode && !initialHydrating) {
          nodes = insertNodesBefore(parentNode, nodes, end)
        }
        ownedNodes = initialHydrating ? collectBetween() : nodes
        if (disposed || isRootDisposed(root) || isRootDisposed(hostRoot)) {
          release()
          return
        }
        currentRoot = root
        currentNodes = ownedNodes
        initialHydrating = false
        committed = true
      } catch (err) {
        if (initialHydrating) {
          currentNodes = collectBetween()
          ownedNodes = []
          initialHydrating = false
        }
        if (!isAsyncRejection(err) && handleSuspend(err as any, root)) {
          release()
          return
        }
        if (handleError(err, { source: 'renderChild' }, root)) {
          release()
          return
        }
        release()
        throw err
      } finally {
        popRoot(prev)
        if (committed) {
          flushOnMount(root)
        } else {
          release()
        }
      }
    })
  } catch (error) {
    const root = currentRoot
    const nodes = currentNodes
    currentRoot = null
    currentNodes = []
    releaseChildNodes(root, nodes)
    throw error
  }

  const cleanup = () => {
    if (disposed) return
    disposed = true
    try {
      dispose()
    } finally {
      clearCurrentNodes()
    }
  }
  registerRootCleanup(cleanup)
  return cleanup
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
    (__fictIsSSR() ? ownerDocument.createComment('fict:child-start') : undefined)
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
      release(work)
      if (prepared === work) prepared = undefined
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
        } else release(work)
        throw error
      }
    })
    restoreHydration()
    if (repairFragment) finalizePendingHydrationRepair(hydrationRepair, repairFragment)
  } catch (error) {
    cleanup()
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

function delegateEvent(name: string, doc: Document): void {
  const events = (doc[$$EVENTS] as Set<string>) || (doc[$$EVENTS] = new Set<string>())
  if (events.has(name)) return
  // Reserve the name across reentrant registrations, but allow a failed
  // document listener to be retried by the next binding.
  events.add(name)
  try {
    doc.addEventListener(name, globalEventHandler)
  } catch (error) {
    events.delete(name)
    throw error
  }
}

/**
 * Clear all delegated event handlers from a document.
 *
 * @param doc - The document to clear handlers from (default: window.document)
 */
export function clearDelegatedEvents(doc: Document = window.document): void {
  const e = doc[$$EVENTS] as Set<string> | undefined
  if (e) {
    for (const name of e.keys()) {
      doc.removeEventListener(name, globalEventHandler)
    }
    delete doc[$$EVENTS]
  }
}

/**
 * Global event handler for delegated events.
 * Walks up the DOM tree to find and call handlers stored as $$eventName properties.
 */
function globalEventHandler(e: Event): void {
  const asNode = (value: unknown): Node | null =>
    value && typeof (value as Node).nodeType === 'number' ? (value as Node) : null
  const asElement = (value: unknown): Element | null => {
    const n = asNode(value)
    if (!n) return null
    if (n.nodeType === 1) return n as Element
    return (n as ChildNode).parentElement
  }

  let node = asElement(e.target)
  const key = delegatedKey(e.type)
  const dataKey = `${key}Data` as `$$${string}Data`
  const oriTarget = e.target
  const oriCurrentTarget = e.currentTarget
  const targetDescriptor = Object.getOwnPropertyDescriptor(e, 'target')
  const currentTargetDescriptor = Object.getOwnPropertyDescriptor(e, 'currentTarget')
  let lastHandled: Element | null = null

  // Retarget helper for shadow DOM and portals
  const retarget = (value: EventTarget) =>
    Object.defineProperty(e, 'target', {
      configurable: true,
      value,
    })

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
        const targetNode = asNode(e.target)
        return targetNode ? node.contains(targetNode) : false
      })()
    ) {
      retarget(shadowHost as EventTarget)
    }
    return true
  }

  // Walk up tree helper
  const walkUpTree = (): void => {
    while (handleNode() && node) {
      node = asElement(node._$host || node.parentNode || (node as unknown as ShadowRoot).host)
    }
  }

  // Simulate currentTarget
  Object.defineProperty(e, 'currentTarget', {
    configurable: true,
    get() {
      return node || oriCurrentTarget || asNode(oriTarget)?.ownerDocument || document
    },
  })

  try {
    // Use composedPath for shadow DOM support
    if (e.composedPath) {
      const path = e.composedPath()
      retarget(path[0] as EventTarget)
      for (let i = 0; i < path.length - 2; i++) {
        const nextNode = asElement(path[i] as EventTarget)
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
    if (targetDescriptor) {
      Object.defineProperty(e, 'target', targetDescriptor)
    } else {
      Reflect.deleteProperty(e, 'target')
    }
    if (currentTargetDescriptor) {
      Object.defineProperty(e, 'currentTarget', currentTargetDescriptor)
    } else {
      Reflect.deleteProperty(e, 'currentTarget')
    }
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

function setEventListener(
  node: Element,
  name: string,
  handler: EventListenerOrEventListenerObject | EventHandlerTuple | null | undefined,
  delegate: boolean,
  options?: boolean | AddEventListenerOptions,
): OwnedEvent | undefined {
  const owner = getCurrentRoot()
  // Read the Web IDL options once. The registration key and native listener
  // must agree even for getters, and removal only needs the original phase.
  if (!delegate && handler && options && typeof options === 'object') {
    const { capture, once, passive, signal } = options
    options = { capture: !!capture, once: !!once }
    if (passive !== undefined) options.passive = !!passive
    if (signal !== undefined) options.signal = signal
  }
  let listener: Invoker | undefined
  if (delegate) {
    const key = delegatedKey(name)
    const host = node as unknown as Record<string, Invoker | undefined>
    if (handler) {
      delegateEvent(name, resolveDelegationDocument(node, owner))
      listener = createEventInvoker(name, handler, node, owner, key)
    }
    const previous = host[key]
    host[key] = listener
    host[key + 'Data'] = undefined
    releaseEvent(node, key, previous)
  } else {
    const key = nativeEventFlags(options)
    if (!handler) {
      removeStoredEventListener(node, name, key)
      return
    }
    listener = createEventInvoker(name, handler, node, owner, key)
    if (!installNativeListener(node, name, listener, key, options)) return
  }
  if (owner && listener) ownEventCleanup(owner, listener[EVENT_CLEANUPS])
  return listener?.[EVENT_CLEANUPS]
}

// Adjacent listener registrations share a cleanup. Stop a group at the
// next unrelated root cleanup to preserve LIFO order. Unlink replacements
// immediately so even a long-lived owner can release the detached element.
function releaseEvent(node: Element, key: string, listener: EventListener | undefined): void {
  const entry = (listener as Invoker | undefined)?.[EVENT_CLEANUPS]
  if (entry?.node === node && entry.key === key) unlinkEvent(entry)
}

function unlinkEvent(entry: OwnedEvent): void {
  if (entry.binding) entry.binding.current = undefined
  const { prev, next, first } = entry
  if (first == null) return
  const owner = entry.rootRef as EventOwner
  entry.first = entry.prev = entry.next = undefined
  if (first) {
    if (next && !next.first) next.first = true
    else {
      // Its cleanup is still in the root stack. Keep the ordering slot but
      // never the old event, handler, element, or registration root.
      const empty: EventSlot = { prev, next, first: 'empty' }
      if (prev) prev.next = empty
      if (next) next.prev = empty
      else owner[EVENT_CLEANUPS] = empty
      return
    }
  }
  if (prev) prev.next = next
  if (next) next.prev = prev
  else owner[EVENT_CLEANUPS] = prev
}

// Pop one event before running host hooks so nested work sees the live tail.
function cleanupEventGroup(): void {
  const owner = getCurrentRoot() as EventOwner
  const entry = owner[EVENT_CLEANUPS]!
  const prev = (owner[EVENT_CLEANUPS] = entry.prev)
  if (prev) prev.next = undefined
  if (!entry.first) owner.cleanups.push(cleanupEventGroup)
  if (entry.first !== 'empty') {
    const event = entry as OwnedEvent
    event.prev = event.first = undefined
    if (event.binding) event.binding.current = undefined
    removeOwnedEvent(event)
  }
}

function removeOwnedEvent(entry: OwnedEvent): void {
  const { node, key } = entry
  if (typeof key === 'number') {
    removeStoredEventListener(node, entry.eventName, key, entry)
  } else {
    const host = node as unknown as Record<string, Invoker | undefined>
    if (host[key]?.[EVENT_CLEANUPS] !== entry) return
    host[key] = undefined
    host[key + 'Data'] = undefined
  }
}

function ownEventCleanup(owner: EventOwner, entry: OwnedEvent): void {
  const tail = owner[EVENT_CLEANUPS]
  const reuse = tail && owner.cleanups[owner.cleanups.length - 1] === cleanupEventGroup
  const empty = reuse && tail.first === 'empty'
  const prev = empty ? tail.prev : tail
  entry.first = !reuse || !!empty
  entry.prev = prev
  if (prev) prev.next = entry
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
  entry.first = null
  const previous = nativeListenerSlot(node, name, flags, listener)
  let adding = false
  try {
    if (previous) {
      detachNativeListener(node, name, previous, flags)
      if (entry.first !== null) return false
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
  if (entry.first !== null) {
    node.removeEventListener(name, listener, capture)
    return false
  }
  entry.first = undefined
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
  const { key, eventName } = listener[EVENT_CLEANUPS]
  let events = table.get(key)
  if (!events) table.set(key, (events = new Map()))
  events.set(eventName, listener)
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
  if (entry.first === null) {
    entry.handler = undefined
    entry.rootRef = undefined
    entry.first = undefined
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

function resolveEventHandlerValue<T>(value: T): T {
  return isStrictlyReactive(value) ? (value() as T) : value
}

function invokeEventTuple(tuple: EventHandlerTuple, event: Event, node: EventTarget | null): void {
  const handler = resolveEventHandlerValue(tuple[0] as EventListenerOrEventListenerObject)
  const hasData = tuple.length > 1
  const data = hasData ? resolveEventData(tuple[1], event) : undefined
  const plain = tuple[2] === DELEGATED_DATA_PLAIN_MARKER
  callEventHandler(
    handler,
    event,
    node,
    data,
    plain || tuple[2] === DELEGATED_DATA_ONLY_MARKER,
    plain,
    hasData,
  )
}

// The invoker and its cleanup share one record. Bound listeners always use
// the registration root, even when an event crosses a portal or document.
function createEventInvoker(
  eventName: string,
  handler: EventListenerOrEventListenerObject | EventHandlerTuple | null | undefined,
  node: Element,
  rootRef: RootContext | undefined,
  key: string | number = '',
): Invoker {
  const entry: OwnedEvent = {
    first: undefined,
    handler,
    rootRef,
    eventName,
    node,
    key,
    prev: undefined,
    next: undefined,
  }
  const invoke = invokeListener.bind(entry) as Invoker
  invoke[EVENT_CLEANUPS] = entry
  return invoke
}

function invokeListener(this: OwnedEvent, event: Event): void {
  withRootContext(this.rootRef, invokeInRoot, this, event)
}

function invokeInRoot(entry: OwnedEvent, event: Event): void {
  runOutsideComponentRender(dispatchListener, entry, event)
}

function dispatchListener(entry: OwnedEvent, event: Event): void {
  const { eventName, node, rootRef, handler } = entry
  try {
    // A reactive handler can select either a callback or a data tuple.
    const current = resolveEventHandlerValue(handler)
    if (Array.isArray(current)) invokeEventTuple(current as EventHandlerTuple, event, node)
    else callEventHandler(current, event, node)
  } catch (err) {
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
): OwnedEvent | undefined {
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
  const binding: { current: OwnedEvent | undefined } = { current: entry }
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

function resolveAssignedChildrenValue(value: FictNode | undefined): FictNode {
  if (typeof value === 'function') {
    return isReactive(value) ? (value as () => FictNode)() : null
  }
  return value ?? null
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

function bindAssignedChildren(node: Element, assigned: FictNode): ChildrenBindingState {
  const hostRoot = getCurrentRoot()
  const revision = signal(0)
  let version = 0
  let currentNodes: Node[] = []
  let currentText: Text | null = null
  let currentRoot: RootContext | null = null
  let initialHydrating = __fictIsHydrating()
  let disposed = false

  const collectCurrentChildren = (): Node[] => Array.from(node.childNodes)

  const clearCurrentNodes = () => {
    const root = currentRoot
    const nodes = currentNodes
    currentRoot = null
    currentNodes = []
    currentText = null
    releaseChildNodes(root, nodes)
  }

  const setTextNode = (textValue: string, shouldInsert: boolean) => {
    if (!shouldInsert) {
      clearCurrentNodes()
      if (node.childNodes.length > 0) {
        node.replaceChildren()
        syncSelectValue(node)
      }
      initialHydrating = false
      return
    }

    if (isHydratingActive() && initialHydrating) {
      const hydratedNodes = collectCurrentChildren()
      if (hydratedNodes.length === 1 && hydratedNodes[0]?.nodeType === 3) {
        const hydratedText = hydratedNodes[0] as Text
        if (hydratedText.data !== textValue) {
          hydratedText.data = textValue
        }
        currentText = hydratedText
        currentNodes = [hydratedText]
        initialHydrating = false
        return
      }
    }

    const textNode = currentText ?? (node.ownerDocument ?? document).createTextNode(textValue)
    if (textNode.data !== textValue) {
      textNode.data = textValue
      syncSelectValue(textNode)
    }

    if (currentNodes.length === 1 && currentNodes[0] === textNode) {
      currentText = textNode
      return
    }

    clearCurrentNodes()

    node.replaceChildren(textNode)
    syncSelectValue(node)
    currentText = textNode
    currentNodes = [textNode]
    initialHydrating = false
  }

  let dispose: Cleanup
  try {
    dispose = createRenderTransaction(() => {
      if (disposed || isRootDisposed(hostRoot)) return
      revision()
      if (assigned === undefined) return
      const root = createRootContext(hostRoot)
      configureRootForDOMParent(root, node, node.ownerDocument ?? document)
      const evaluationRoot = pushRoot(root)
      let value: FictNode
      try {
        value = resolveAssignedChildrenValue(assigned)
      } catch (error) {
        if (initialHydrating) {
          currentNodes = collectCurrentChildren()
          initialHydrating = false
        }
        rollbackRootAfterFailure(root)
        throw error
      } finally {
        popRoot(evaluationRoot)
      }
      if (disposed || isRootDisposed(root) || isRootDisposed(hostRoot)) {
        destroyRoot(root)
        return
      }
      if (isPrimitiveChild(value)) {
        destroyRoot(root)
        const textValue = value == null || typeof value === 'boolean' ? '' : String(value)
        const shouldInsert = value != null && typeof value !== 'boolean'
        setTextNode(textValue, shouldInsert)
        // The child effect can run after assign() has released the live value.
        syncTextareaDefault(node)
        return
      }

      try {
        clearCurrentNodes()
      } catch (error) {
        rollbackRootAfterFailure(root)
        throw error
      }
      if (disposed || isRootDisposed(root) || isRootDisposed(hostRoot)) {
        destroyRoot(root)
        return
      }

      const prev = pushRoot(root)
      let nodes: Node[]
      let ownedNodes: Node[] = []
      let currentHydratedNodes: Node[] | undefined
      let committed = false
      try {
        const ownerDocument = root.ownerDocument ?? document
        const createValue = () => materializeChild(value, createElement, ownerDocument)

        const newNode =
          isHydratingActive() && initialHydrating
            ? hydrateChildren(node, () => untrack(createValue))
            : untrack(createValue)

        nodes = toNodeArray(newNode, ownerDocument)
        ownedNodes = nodes
        if (disposed || isRootDisposed(root) || isRootDisposed(hostRoot)) {
          return
        }
        if (root.suspended && !root.graphSuspended) {
          if (initialHydrating) {
            currentNodes = collectCurrentChildren()
            ownedNodes = []
            initialHydrating = false
          }
          return
        }

        if (initialHydrating) {
          const hydratedNodes = collectCurrentChildren()
          const reuseHydratedNodes =
            hydratedNodes.length === nodes.length &&
            nodes.every((candidate, index) => candidate === hydratedNodes[index])
          if (reuseHydratedNodes) {
            currentHydratedNodes = hydratedNodes
          } else {
            node.replaceChildren(...nodes)
          }
        } else {
          node.replaceChildren(...nodes)
        }
        syncTextareaDefault(node)
        syncSelectValue(node)
        ownedNodes = currentHydratedNodes ?? nodes
        if (disposed || isRootDisposed(root) || isRootDisposed(hostRoot)) {
          return
        }
        currentRoot = root
        currentNodes = ownedNodes
        initialHydrating = false
        committed = true
      } catch (err) {
        if (initialHydrating) {
          currentNodes = collectCurrentChildren()
          ownedNodes = []
          initialHydrating = false
        }
        if (!isAsyncRejection(err) && handleSuspend(err as any, root)) return
        if (!handleError(err, { source: 'renderChild' }, root)) throw err
      } finally {
        popRoot(prev)
        if (committed) flushOnMount(root)
        else releaseChildNodes(root, ownedNodes)
      }
    })
  } catch (error) {
    clearCurrentNodes()
    throw error
  }

  return {
    owner: hostRoot,
    value(next) {
      if (assigned === next) return
      assigned = next
      // Retire the old subtree before a property can replace its contents.
      // A version also handles removing and restoring the same child in a batch.
      revision(++version)
      if (next === undefined) clearCurrentNodes()
    },
    cleanup() {
      if (disposed) return
      disposed = true
      try {
        dispose()
      } finally {
        clearCurrentNodes()
      }
    },
  }
}

function updateChildrenBinding(node: Element, value: FictNode): void {
  const host = node as { [CHILDREN_BINDING_CACHE]?: ChildrenBindingState }
  const state = host[CHILDREN_BINDING_CACHE]
  if (state && state.owner === getCurrentRoot()) return state.value(value)
  if (state) {
    delete host[CHILDREN_BINDING_CACHE]
    state.cleanup()
  }
  if (value === undefined) return

  const next = untrack(() => bindAssignedChildren(node, value))
  host[CHILDREN_BINDING_CACHE] = next
  registerRootCleanup(() => {
    if (host[CHILDREN_BINDING_CACHE] === next) delete host[CHILDREN_BINDING_CACHE]
    next.cleanup()
  })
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

function registerSpreadLayer(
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

function updateSpreadLayer(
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
      let invoke: EventListener | undefined = createEventInvoker(
        name,
        source as EventListener,
        node,
        layer.owner,
      )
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

// ============================================================================
// Spread Props
// ============================================================================

/**
 * Apply spread props to an element with reactive updates.
 * This handles dynamic spread like `<div {...props}>`.
 *
 * @param node - The element to apply props to
 * @param props - The props object (may have reactive getters)
 * @param isSVG - Whether this is an SVG element
 * @param skipChildren - Whether to skip children handling
 * @returns The previous props for tracking changes
 *
 * @example
 * ```ts
 * // Compiler output for <div {...props} />
 * spread(el, props, false, false)
 * ```
 */
export function spread(
  node: Element,
  props: Record<string, unknown> | (() => Record<string, unknown>) = {},
  namespace: boolean | 'mathml' = false,
  skipChildren = false,
  exclude: readonly string[] = [],
): Record<string, unknown> {
  const excludedProps = exclude.length > 0 ? new Set(exclude) : undefined
  const layer: SpreadLayer = {
    props: {},
    owner: getCurrentRoot(),
    excludedProps,
    namespace,
    skipChildren,
  }
  const spreadState = registerSpreadLayer(node, layer)
  spreadState.writeChildren = updateChildrenBinding
  const resolveProps = (): Record<string, unknown> => {
    const next = typeof props === 'function' ? (props as () => Record<string, unknown>)() : props
    if (!next || typeof next !== 'object') return {}
    return next
  }
  const resolveRef = (): unknown => {
    const next = resolveProps()
    return propertyIsEnumerable.call(next, 'ref') ? next.ref : null
  }

  // Handle ref
  if (!excludedProps?.has('ref')) {
    bindRef(node, (typeof props === 'function' ? reactive(resolveRef) : resolveRef()) ?? null)
  }

  // Handle all other props
  createRenderBinding(
    () => {
      const props = resolveProps()
      const snapshot = Object.create(null) as Record<string, unknown>
      for (const key of Object.keys(props)) snapshot[key] = props[key]
      return snapshot
    },
    next => updateSpreadLayer(node, spreadState, layer, next),
  )

  return spreadState.prevProps
}

/**
 * Assign props to a node, tracking previous values for efficient updates.
 * This is the core prop assignment logic used by spread.
 *
 * @param node - The element to assign props to
 * @param props - New props object
 * @param isSVG - Whether this is an SVG element
 * @param skipChildren - Whether to skip children handling
 * @param prevProps - Previous props for comparison
 * @param skipRef - Whether to skip ref handling
 */
export function assign(
  node: Element,
  props: Record<string, unknown>,
  namespace: boolean | 'mathml' = false,
  skipChildren = false,
  prevProps: Record<string, unknown> = {},
  skipRef = false,
  excludedProps?: ReadonlySet<string>,
  owners?: Record<string, RootContext | undefined>,
): void {
  assignProps(
    node,
    props,
    namespace,
    skipChildren ? undefined : updateChildrenBinding,
    prevProps,
    skipRef,
    excludedProps,
    owners,
  )
}

function assignProps(
  node: Element,
  props: Record<string, unknown>,
  namespace: boolean | 'mathml',
  writeChildren: typeof updateChildrenBinding | undefined,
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
// Conditional Rendering
// ============================================================================

/**
 * Create a conditional rendering binding.
 * Efficiently renders one of two branches based on a condition.
 *
 * This is an optimized version for `{condition ? <A /> : <B />}` patterns
 * where both branches are known statically.
 *
 * @example
 * ```ts
 * // Compiler output for {show ? <A /> : <B />}
 * createConditional(
 *   () => $show(),
 *   () => jsx(A, {}),
 *   () => jsx(B, {}),
 *   createElement
 * )
 * ```
 */
export function createConditional(
  condition: () => unknown,
  renderTrue: () => FictNode,
  createElementFn: CreateElementFn,
  renderFalse?: () => FictNode,
  startOverride?: Comment,
  endOverride?: Comment,
  options?: ConditionalBindingOptions,
): BindingHandle {
  const trackBranchReads = options?.trackBranchReads === true
  const hostRoot = getCurrentRoot()
  const useProvided = !!(startOverride && endOverride)
  const hydratedRange = useProvided ? null : claimConditionalRange()
  const hydrationRepair = useProvided || hydratedRange ? null : getPendingHydrationRepairToken()
  const markerOwnerDocument =
    startOverride?.ownerDocument ??
    endOverride?.ownerDocument ??
    hostRoot?.ownerDocument ??
    document
  const startMarker = useProvided
    ? startOverride!
    : (hydratedRange?.start ?? markerOwnerDocument.createComment('fict:cond:start'))
  const endMarker = useProvided
    ? endOverride!
    : (hydratedRange?.end ?? markerOwnerDocument.createComment('fict:cond:end'))
  const fragment = useProvided ? startMarker : markerOwnerDocument.createDocumentFragment()
  if (!useProvided && !hydratedRange) {
    ;(fragment as DocumentFragment).append(startMarker, endMarker)
  }

  let currentNodes: Node[] = []
  let currentRoot: RootContext | null = null
  let lastCondition: boolean | undefined = undefined
  let pendingRender = false
  let initialHydrating = useProvided ? __fictIsHydrating() : !!hydratedRange
  let disposed = false
  const clearCurrentBranch = () => {
    const root = currentRoot
    const nodes = currentNodes
    currentRoot = null
    currentNodes = []
    releaseChildNodes(root, nodes)
  }

  const collectBetween = () => nodesBetween(startMarker, endMarker)

  // Use computed to memoize condition value - this prevents the effect from
  // re-running when condition dependencies change but the boolean result stays same.
  // This is critical because re-running the effect would purge child effect deps
  // (like bindText) even if we early-return, breaking fine-grained reactivity.
  const conditionMemo = computed(() => {
    const value = condition()
    // AND returns its falsy operand. Reuse the evaluated value for its branch,
    // and only collapse truthy operands to a shared branch key.
    return options?.preserveFalsy && !value ? value : !!value
  })

  const prepareBranch = (
    render: (() => FictNode) | undefined,
    parent: ParentNode & Node,
    deferRefs: boolean,
  ): { root: RootContext | null; nodes: Node[]; handled: boolean } => {
    if (!render) {
      return { root: null, nodes: [], handled: false }
    }

    const root = createRootContext(hostRoot)
    configureRootForDOMParent(root, parent, markerOwnerDocument)
    if (deferRefs) {
      deferRootRefAssignments(root)
    }

    const prevRender = pushRoot(root)
    let output: FictNode | undefined
    try {
      // Use untrack for ordinary branches so nested signal reads do not make
      // the conditional effect own child dependencies.
      output = trackBranchReads ? render() : untrack(render)
    } catch (err) {
      try {
        if (!isAsyncRejection(err) && handleSuspend(err as any, root)) {
          return { root: null, nodes: [], handled: true }
        }
        if (handleError(err, { source: 'renderChild' }, root)) {
          return { root: null, nodes: [], handled: true }
        }
        throw err
      } finally {
        destroyRoot(root)
      }
    } finally {
      popRoot(prevRender)
    }

    const prevCreate = pushRoot(root)
    try {
      if (output == null || output === false) {
        return { root, nodes: [], handled: false }
      }
      const el = untrack(() => createElementFn(output))
      return {
        root,
        nodes: toNodeArray(el, root.ownerDocument ?? markerOwnerDocument),
        handled: false,
      }
    } catch (err) {
      try {
        if (!isAsyncRejection(err) && handleSuspend(err as any, root)) {
          return { root: null, nodes: [], handled: true }
        }
        if (handleError(err, { source: 'renderChild' }, root)) {
          return { root: null, nodes: [], handled: true }
        }
        throw err
      } finally {
        destroyRoot(root)
      }
    } finally {
      popRoot(prevCreate)
    }
  }

  const commitBranch = (
    cond: boolean,
    root: RootContext | null,
    nodes: Node[],
    parent: ParentNode & Node,
  ): void => {
    const previousRoot = currentRoot
    const previousNodes = currentNodes
    let inserted = false

    try {
      if (nodes.length > 0) {
        nodes = insertNodesBefore(parent, nodes, endMarker)
      }
      inserted = true

      currentNodes = nodes
      currentRoot = root
      lastCondition = cond

      try {
        if (previousRoot) {
          destroyRoot(previousRoot)
        }
      } finally {
        removeNodes(previousNodes)
      }

      if (root) {
        flushDeferredRefAssignments(root)
        flushOnMount(root)
      }
    } catch (err) {
      if (!inserted) {
        removeNodes(nodes)
        if (root) {
          destroyRoot(root)
        }
        currentNodes = previousNodes
        currentRoot = previousRoot
      }
      throw err
    }
  }

  const runConditional = () => {
    let cond: boolean
    let conditionValue: unknown
    try {
      conditionValue = conditionMemo()
      cond = !!conditionValue
    } catch (error) {
      if (initialHydrating) {
        currentNodes = collectBetween()
        initialHydrating = false
      }
      throw error
    }
    const parent = startMarker.parentNode as (ParentNode & Node) | null
    if (!parent) {
      pendingRender = true
      return
    }
    pendingRender = false
    const renderFalseBranch = options?.preserveFalsy
      ? () => conditionValue as FictNode
      : renderFalse

    if (isHydratingActive() && initialHydrating) {
      initialHydrating = false
      lastCondition = cond

      const render = cond ? renderTrue : renderFalseBranch
      if (!render) {
        currentNodes = collectBetween()
        return
      }

      const root = createRootContext(hostRoot)
      configureRootForDOMParent(root, parent, markerOwnerDocument)
      const prev = pushRoot(root)
      let committed = false
      try {
        // Call render() INSIDE hydrateRange so that template() and insertBetween
        // see the correct hydration context for the conditional content
        hydrateRange(
          startMarker.nextSibling,
          endMarker,
          parent.ownerDocument ?? markerOwnerDocument,
          () => {
            const output = trackBranchReads ? render() : untrack(render)
            if (output == null || output === false) {
              return
            }
            untrack(() => createElementFn(output))
          },
        )
        currentNodes = collectBetween()
        currentRoot = root
        committed = true
      } catch (err) {
        currentNodes = collectBetween()
        try {
          if (!isAsyncRejection(err) && handleSuspend(err as any, root)) {
            return
          }
          if (handleError(err, { source: 'renderChild' }, root)) {
            return
          }
          throw err
        } finally {
          destroyRoot(root)
        }
      } finally {
        popRoot(prev)
        if (committed) {
          flushOnMount(root)
        }
      }
      return
    }

    if (!trackBranchReads && !(options?.preserveFalsy && !cond)) {
      if (lastCondition === cond && currentNodes.length > 0) {
        return
      }
      if (lastCondition === cond && lastCondition === false && renderFalse === undefined) {
        return
      }
    } else if (lastCondition === cond) {
      const render = cond ? renderTrue : renderFalseBranch
      const next = prepareBranch(render, parent, true)
      if (next.handled) {
        return
      }

      commitBranch(cond, next.root, next.nodes, parent)
      return
    }

    const render = cond ? renderTrue : renderFalseBranch
    const next = prepareBranch(render, parent, lastCondition !== undefined)
    if (next.handled) {
      return
    }
    commitBranch(cond, next.root, next.nodes, parent)
  }

  let dispose: Cleanup
  const restoreHydrationClaims = suppressHydrationClaimsForPendingRepair(hydrationRepair)
  try {
    dispose = createRenderTransaction(runConditional)
  } catch (error) {
    clearCurrentBranch()
    throw error
  } finally {
    restoreHydrationClaims()
  }

  return {
    marker: hydratedRange
      ? hydratedRangeFragment(startMarker, endMarker)
      : (finalizePendingHydrationRepair(hydrationRepair, fragment) as Comment | DocumentFragment),
    flush: () => {
      if (disposed) return
      if (pendingRender) {
        runConditional()
      }
    },
    dispose: () => {
      if (disposed) return
      disposed = true
      try {
        dispose()
      } finally {
        try {
          clearCurrentBranch()
        } finally {
          startMarker.parentNode?.removeChild(startMarker)
          endMarker.parentNode?.removeChild(endMarker)
        }
      }
    },
  }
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
        if (!isAsyncRejection(err) && handleSuspend(err as any, root)) return
        if (!handleError(err, { source: 'renderChild' }, root)) throw err
      } finally {
        popRoot(prev)
        if (committed) {
          flushDeferredRefAssignments(root)
          flushOnMount(root)
        } else {
          releaseChildNodes(root, nodes)
        }
      }
    })
  } catch (error) {
    portalDispose()
    throw error
  }

  return {
    marker,
    dispose: portalDispose,
  }
}

// DOM utility functions are imported from './node-ops' to avoid duplication
