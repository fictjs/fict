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
  DelegatedEvents,
  UnitlessStyles,
  Properties,
  ChildProperties,
  getPropAlias,
  normalizeSVGAttributeName,
  resolveNamespacedAttribute,
} from './constants'
import { isNodeLike } from './dom-guards'
import { assertValidDOMAttributeName } from './dom-names'
import { createRenderBinding, createRenderTransaction } from './effect'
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
  withHydration,
  withHydrationRange,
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
  registerRootCleanup,
  resolveParentOwnerDocument,
  resolveParentRenderNamespace,
  withRootContext,
  type RootContext,
} from './lifecycle'
import { toNodeArray, removeNodes, insertNodesBefore, takeHydratedInsertStart } from './node-ops'
import { runOutsideComponentRender } from './render-phase'
import { __fictIsHydrating, __fictIsSSR } from './resume'
import { batch } from './scheduler'
import { registerSelectValueSetter, syncSelectValue } from './select-value'
import {
  computed,
  signal,
  untrack,
  isSignal,
  isComputed,
  isEffect,
  isEffectScope,
  isAsyncRejection,
} from './signal'
import type { Cleanup, FictNode, FictVNode } from './types'
import { createVNodeReconciler, type VNodePlan } from './vnode-reconcile'

const isDev =
  typeof __DEV__ !== 'undefined'
    ? __DEV__
    : typeof process !== 'undefined' && process.env?.NODE_ENV !== 'production'

const TEXT_CACHE = Symbol('fict:text')
const ATTR_CACHE = Symbol('fict:attr')
const PROP_CACHE = Symbol('fict:prop')
const STYLE_CACHE = Symbol('fict:style')
const CLASS_STATE_CACHE = Symbol('fict:class-state')
const CLASS_VALUE_CACHE = Symbol('fict:class-value')
const EVENT_LISTENER_CACHE = Symbol('fict:event-listener-cache')
const REF_ASSIGN_CACHE = Symbol('fict:ref-assign-cache')
const CHILDREN_BINDING_CACHE = Symbol('fict:children-binding-cache')
const SPREAD_STATE_CACHE = Symbol('fict:spread-state-cache')
const EVENT_ERROR_ROOTS = new WeakMap<EventTarget, RootContext>()
const eventCleanups = new WeakMap<RootContext, WeakMap<Element, Map<string, Cleanup>>>()
const NON_REACTIVE_FN_MARKER = Symbol.for('fict:non-reactive-fn')
const REACTIVE_FN_MARKER = Symbol.for('fict:reactive-fn')
const NON_REACTIVE_FN_REGISTRY_KEY = Symbol.for('fict:non-reactive-fn-registry')
const REACTIVE_FN_REGISTRY_KEY = Symbol.for('fict:reactive-fn-registry')
const PROP_GETTER_REGISTRY_KEY = Symbol.for('fict:prop-getter-registry')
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

type NonReactiveRegistryHost = typeof globalThis & {
  [NON_REACTIVE_FN_REGISTRY_KEY]?: WeakSet<(...args: unknown[]) => unknown>
  [REACTIVE_FN_REGISTRY_KEY]?: WeakSet<(...args: unknown[]) => unknown>
  [PROP_GETTER_REGISTRY_KEY]?: WeakSet<(...args: unknown[]) => unknown>
}

interface StoredEventListener {
  listener: EventListener
  handler: EventListenerOrEventListenerObject | EventHandlerTuple
  owner: RootContext | undefined
  options: boolean | AddEventListenerOptions | undefined
}

interface ChildrenBindingState {
  cleanup: Cleanup | undefined
  value: (next?: FictNode | undefined) => FictNode | void
  owner: RootContext | undefined
}

interface AssignedRefState {
  cleanup: Cleanup | undefined
  owner: RootContext | undefined
  registeredCleanup: boolean
  value: ((next?: unknown) => unknown | void) | undefined
}

interface SpreadLayer {
  owner: RootContext | undefined
  props: Record<string, unknown>
  excludedProps?: ReadonlySet<string> | undefined
  namespace: boolean | 'mathml'
  skipChildren: boolean
}

interface SpreadState {
  retained?: string[]
  layers: SpreadLayer[]
  prevProps: Record<string, unknown>
}

type EventListenerStore = Map<string, StoredEventListener>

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
  'checked',
  'selected',
  'disabled',
  'readOnly',
  'multiple',
  'muted',
])

function isStandardEventKey(prop: string): boolean {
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

function getNonReactiveFnRegistry(): WeakSet<(...args: unknown[]) => unknown> {
  const host = globalThis as NonReactiveRegistryHost
  let registry = host[NON_REACTIVE_FN_REGISTRY_KEY]
  if (!registry) {
    registry = new WeakSet<(...args: unknown[]) => unknown>()
    host[NON_REACTIVE_FN_REGISTRY_KEY] = registry
  }
  return registry
}

function getReactiveFnRegistry(): WeakSet<(...args: unknown[]) => unknown> {
  const host = globalThis as NonReactiveRegistryHost
  let registry = host[REACTIVE_FN_REGISTRY_KEY]
  if (!registry) {
    registry = new WeakSet<(...args: unknown[]) => unknown>()
    host[REACTIVE_FN_REGISTRY_KEY] = registry
  }
  return registry
}

function getPropGetterRegistry(): WeakSet<(...args: unknown[]) => unknown> {
  const host = globalThis as NonReactiveRegistryHost
  let registry = host[PROP_GETTER_REGISTRY_KEY]
  if (!registry) {
    registry = new WeakSet<(...args: unknown[]) => unknown>()
    host[PROP_GETTER_REGISTRY_KEY] = registry
  }
  return registry
}

function isExplicitReactiveFn(value: unknown): boolean {
  if (typeof value !== 'function') return false
  if (getReactiveFnRegistry().has(value as (...args: unknown[]) => unknown)) return true
  return (
    (value as ((...args: unknown[]) => unknown) & { [REACTIVE_FN_MARKER]?: boolean })[
      REACTIVE_FN_MARKER
    ] === true
  )
}

// ============================================================================
// Type Definitions
// ============================================================================

/** A reactive value that can be either static or a getter function */
export type MaybeReactive<T> = T | (() => T)

/** Internal type for createElement function reference */
export type CreateElementFn = (node: FictNode) => Node

let registeredCreateElement: CreateElementFn | undefined

export function registerCreateElement(fn: CreateElementFn): void {
  registeredCreateElement = fn
}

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

  // Check for runtime-created signals/computed (most reliable)
  if (isSignal(value) || isComputed(value)) return true

  // Explicit markers for prop/compiler/user-authored reactive getters.
  if (isPropGetterFn(value) || isExplicitReactiveFn(value)) return true

  // Exclude effect disposers and effect scopes.
  if (isEffect(value) || isEffectScope(value)) return false

  return false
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

// Import-like check for prop getter marker without circular dependency
const PROP_GETTER_MARKER = Symbol.for('fict:prop-getter')
function isPropGetterFn(value: unknown): boolean {
  if (typeof value !== 'function') return false
  if (getPropGetterRegistry().has(value as (...args: unknown[]) => unknown)) return true
  return (value as any)[PROP_GETTER_MARKER] === true
}

function isNonReactiveFn(value: unknown): boolean {
  if (typeof value !== 'function') return false
  if (getNonReactiveFnRegistry().has(value as (...args: unknown[]) => unknown)) return true
  return (
    (value as ((...args: unknown[]) => unknown) & { [NON_REACTIVE_FN_MARKER]?: boolean })[
      NON_REACTIVE_FN_MARKER
    ] === true
  )
}

/**
 * Mark a function as non-reactive so runtime bindings won't treat it as a getter.
 * Useful for callback props / function-as-child patterns that must remain callbacks.
 */
export function nonReactive<T extends (...args: unknown[]) => unknown>(fn: T): T {
  getNonReactiveFnRegistry().add(fn as (...args: unknown[]) => unknown)
  return fn
}

/**
 * Mark a zero-arg function as an explicit reactive getter.
 * Useful when authoring runtime code manually and you need function values
 * to participate in reactive binding without relying on heuristics.
 */
export function reactive<T>(fn: () => T): () => T {
  getReactiveFnRegistry().add(fn as (...args: unknown[]) => unknown)
  if (Object.isExtensible(fn)) {
    try {
      ;(fn as (() => T) & { [REACTIVE_FN_MARKER]?: boolean })[REACTIVE_FN_MARKER] = true
    } catch {
      // Ignore marker failures on non-standard function objects.
    }
  }
  return fn
}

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
  const invoke = (fn: EventListenerOrEventListenerObject | null | undefined): void => {
    if (typeof fn === 'function') {
      const result = !hasData
        ? (fn as EventListener).call(context, event)
        : dataOnly
          ? (fn as (data: unknown) => unknown).call(context, data)
          : (fn as (data: unknown, e: Event) => unknown).call(context, data, event)

      if (typeof result === 'function' && result !== fn) {
        if (!hasData) {
          ;(result as EventListener).call(context, event)
        } else if (dataOnly) {
          ;(result as (data: unknown) => unknown).call(context, data)
        } else {
          ;(result as (data: unknown, e: Event) => unknown).call(context, data, event)
        }
      } else if (result && typeof (result as EventListenerObject).handleEvent === 'function') {
        ;(result as EventListenerObject).handleEvent.call(result as EventListenerObject, event)
      }
    } else if (fn && typeof fn.handleEvent === 'function') {
      fn.handleEvent.call(fn, event)
    }
  }

  invoke(handler)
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
    createRenderBinding(value as () => unknown, next => setText(text, next))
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
  return createRenderBinding(getValue, next => setText(textNode, next))
}

/**
 * Bind a reactive value to an element's textContent.
 * Used for raw-text/RCDATA elements where parser comment slots become text.
 */
export function bindTextContent(el: Element, getValue: () => unknown): Cleanup {
  return createRenderBinding(getValue, next => setTextContent(el, next))
}

/**
 * Patch text node content with per-node value caching.
 * This is the low-level primitive used by compiled render effects.
 */
export function setText(textNode: Text, value: unknown): void {
  const next = formatTextValue(value)
  const cache = textNode as unknown as Record<PropertyKey, unknown>
  const prev = cache[TEXT_CACHE]
  if (prev === next && textNode.data === next) return
  cache[TEXT_CACHE] = next
  if (textNode.data !== next) {
    textNode.data = next
    syncSelectValue(textNode)
  }
}

/**
 * Patch element textContent with the same formatting semantics as text nodes.
 */
export function setTextContent(el: Element, value: unknown): void {
  const next = formatTextValue(value)
  const cache = el as unknown as Record<PropertyKey, unknown>
  const prev = cache[TEXT_CACHE]
  if (prev === next && el.textContent === next) return
  cache[TEXT_CACHE] = next
  if (el.textContent !== next) {
    el.textContent = next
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
  return String(registeredCreateElement ? materializeTextValue(value) : value)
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
    return registeredCreateElement!(candidate as FictVNode)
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
  assertValidDOMAttributeName(key)
  const namespaced = resolveNamespacedAttribute(key)
  if (namespaced) {
    assertValidDOMAttributeName(namespaced.qualifiedName, true, namespaced.namespace)
  }
  const cacheTarget = el as unknown as Record<PropertyKey, unknown>
  const attrCache =
    (cacheTarget[ATTR_CACHE] as Record<string, unknown> | undefined) ??
    (cacheTarget[ATTR_CACHE] = Object.create(null))
  if (attrCache[key] === value && isAttributeCurrent(el, key, value, namespaced)) return
  attrCache[key] = value

  if (namespaced) {
    if (value === undefined || value === null || value === false) {
      el.removeAttributeNS(namespaced.namespace, namespaced.localName)
    } else if (value === true) {
      el.setAttributeNS(namespaced.namespace, namespaced.qualifiedName, '')
    } else {
      el.setAttributeNS(namespaced.namespace, namespaced.qualifiedName, String(value))
    }
    return
  }

  if (typeof value === 'boolean' && shouldStringifyBooleanAttribute(key)) {
    el.setAttribute(key, String(value))
    return
  }

  if (value === undefined || value === null || value === false) {
    el.removeAttribute(key)
  } else if (value === true) {
    el.setAttribute(key, '')
  } else {
    el.setAttribute(key, String(value))
  }
  syncFormAttribute(el, key)
}

function isAttributeCurrent(
  el: Element,
  key: string,
  value: unknown,
  namespaced: ReturnType<typeof resolveNamespacedAttribute>,
): boolean {
  if (value === undefined || value === null || value === false) {
    return namespaced
      ? !el.hasAttributeNS(namespaced.namespace, namespaced.localName)
      : !el.hasAttribute(key)
  }

  const expected =
    value === true
      ? ''
      : !namespaced && typeof value === 'boolean' && shouldStringifyBooleanAttribute(key)
        ? String(value)
        : String(value)

  return namespaced
    ? el.getAttributeNS(namespaced.namespace, namespaced.localName) === expected
    : el.getAttribute(key) === expected
}

/**
 * Bind a reactive value to an element's property.
 */
export function bindProperty(el: Element, key: string, getValue: () => unknown): Cleanup {
  if (key === 'textContent') {
    // A fixed property needs no per-element property dictionary. Keep property
    // coercion (including booleans/objects) distinct from JSX text formatting,
    // and check the live DOM so an external mutation is repaired on the next run.
    let previous: unknown
    return createRenderBinding(getValue, value => {
      const next = value == null ? '' : value
      if (previous === value && el.textContent === next) return
      el.textContent = next as string
      previous = value
    })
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

export function setElementProperty(el: Element, key: string, value: unknown): void {
  // linkedom exposes select.value as a getter, and some server DOMs select
  // every duplicate value. Apply the browser's first-match algorithm directly
  // so client and SSR output agree.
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
  if (el.localName === 'option' || key === 'textContent' || key === 'innerHTML') {
    syncSelectValue(el)
  }
}

function applySelectValue(select: HTMLSelectElement, value: unknown): void {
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
  const matched = options.find(option => option.value === expected)
  for (const option of options) option.selected = false
  if (matched) matched.selected = true
  else select.selectedIndex = -1
}

function setOrdinaryElementProperty(el: Element, key: string, value: unknown): void {
  if (__fictIsSSR() && el.namespaceURI === 'http://www.w3.org/1999/xhtml') {
    // These live properties are not consistently reflected by server DOMs
    // (checked/selected/muted are also deliberately unreflected in browsers).
    // SSR must encode their initial state in HTML before child setup, notably
    // so option selection observes a select's multiple attribute.
    const tag = el.localName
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

function normalizePropertyValue(key: string, value: unknown): unknown {
  if (PROPERTY_BINDING_KEYS.has(key) && (value === undefined || value === null)) {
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
    createRenderBinding(value as () => string | Record<string, string | number> | null, next =>
      setStyle(el, next),
    )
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
  return createRenderBinding(getValue, next => setStyle(el, next))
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
  if ((value === null || value === undefined) && (prev === null || prev === undefined)) return
  applyStyle(target, value, prev)
  cache[STYLE_CACHE] = snapshotStyleValue(value)
}

function snapshotStyleValue(value: unknown): unknown {
  if (!value || typeof value !== 'object') return value

  const styles = value as Record<string, string | number | null | undefined>
  const snapshot: Record<string, string | number | null | undefined> = {}
  for (const key in styles) {
    if (hasOwn.call(styles, key)) {
      snapshot[key] = styles[key]
    }
  }
  return snapshot
}

/**
 * Apply a style value to an element
 */
function applyStyle(
  el: Element & { style: CSSStyleDeclaration },
  value: unknown,
  prev: unknown,
): void {
  if (typeof value === 'string') {
    el.style.cssText = value
  } else if (value && typeof value === 'object') {
    const styles = value as Record<string, string | number>

    // If we previously set styles via string, clear before applying object map
    if (typeof prev === 'string') {
      el.style.cssText = ''
    }

    // Remove styles that were present in prev but not in current
    if (prev && typeof prev === 'object') {
      const prevStyles = prev as Record<string, string | number>
      for (const key in prevStyles) {
        if (!hasOwn.call(prevStyles, key)) continue
        if (!hasOwn.call(styles, key)) {
          const cssProperty = normalizeStyleProperty(key)
          el.style.removeProperty(cssProperty)
        }
      }
    }

    for (const prop in styles) {
      if (!hasOwn.call(styles, prop)) continue
      const v = styles[prop]
      if (v != null) {
        const cssProperty = normalizeStyleProperty(prop)
        const unitless =
          cssProperty.startsWith('--') ||
          isUnitlessStyleProperty(prop) ||
          isUnitlessStyleProperty(cssProperty)
        const valueStr = typeof v === 'number' && !unitless ? `${v}px` : String(v)
        el.style.setProperty(cssProperty, valueStr)
      } else {
        const cssProperty = normalizeStyleProperty(prop)
        el.style.removeProperty(cssProperty) // Handle null/undefined values by removing
      }
    }
  } else {
    // If value is null/undefined, we might want to clear styles set by PREVIOUS binding?
    // But blindly clearing cssText is dangerous.
    // Ideally we remove keys from prev.
    if (prev && typeof prev === 'object') {
      const prevStyles = prev as Record<string, string | number>
      for (const key in prevStyles) {
        if (!hasOwn.call(prevStyles, key)) continue
        const cssProperty = normalizeStyleProperty(key)
        el.style.removeProperty(cssProperty)
      }
    } else if (typeof prev === 'string') {
      el.style.cssText = ''
    }
  }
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
    createRenderBinding(value as () => string | Record<string, boolean> | null | undefined, next =>
      setClass(el, next),
    )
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
  return createRenderBinding(getValue, next => setClass(el, next))
}

/**
 * Patch class value using per-node cached class state.
 */
export function setClass(
  el: Element,
  value: string | Record<string, boolean> | null | undefined,
): void {
  const cache = el as unknown as Record<PropertyKey, unknown>
  const prevValue = cache[CLASS_VALUE_CACHE]
  const prevState = (cache[CLASS_STATE_CACHE] as Record<string, boolean> | undefined) ?? {}

  // Preserve existing behavior: short-circuit only for stable string values.
  if (typeof value === 'string') {
    if (typeof prevValue === 'string' && prevValue === value && getClassString(el) === value) return
    setClassString(el, value)
    cache[CLASS_STATE_CACHE] = {}
    cache[CLASS_VALUE_CACHE] = value
    return
  }

  if (typeof prevValue === 'string') {
    setClassString(el, '')
  }
  cache[CLASS_STATE_CACHE] = applyClass(el, value, prevState)
  cache[CLASS_VALUE_CACHE] = value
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
    if (typeof value === 'function' && isReactive(value)) {
      createChildBinding(fragment, value as () => FictNode, createElementFn)
    } else {
      for (const node of toNodeArray(createElementFn(value), ownerDocument)) {
        fragment.appendChild(node)
      }
    }
  }
  return Array.from(fragment.childNodes)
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
      } else {
        const dynamicText = hydratedText.data.slice(expectedStaticPrefix.length)
        hydratedText.data = expectedStaticPrefix
        currentText = markerOwnerDocument.createTextNode(dynamicText)
        marker.parentNode?.insertBefore(currentText, marker)
      }
      currentNodes = [currentText]
    }
  }

  const clearCurrentNodes = () => {
    const root = currentRoot
    const nodes = currentNodes
    currentRoot = null
    currentNodes = []
    try {
      if (root) destroyRoot(root)
    } finally {
      removeNodes(nodes)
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
    let committed = false
    try {
      const fragment = withHydrationRange(start, marker, markerOwnerDocument, () =>
        hydrateFragment(markerOwnerDocument, () => {
          // A helper or children getter can itself create template nodes, so
          // evaluation must run inside the same range as materialization.
          const value = getValue()
          primitive =
            value == null || ['string', 'number', 'bigint', 'boolean'].includes(typeof value)
          if (primitive) {
            if (value != null && typeof value !== 'boolean') {
              const text = String(value)
              claimText(text, () => markerOwnerDocument.createTextNode(text))
            }
          } else if (createFn) {
            // The DOM array path preserves live hydration nodes and gives
            // reactive functions their own child binding without reparenting.
            untrack(() =>
              createFn!(typeof value === 'function' && isReactive(value) ? [value] : value),
            )
          }
        }),
      )
      currentNodes = toNodeArray(fragment, markerOwnerDocument)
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
      if (initialHydrating && isHydratingActive() && hydrationStart && createFn) {
        hydrateInitialContent(currentText ?? hydrationStart, root)
        return
      }
      const evaluationRoot = pushRoot(root)
      let value: FictNode
      try {
        value = getValue()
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
      const isPrimitive =
        value == null ||
        value === false ||
        typeof value === 'string' ||
        typeof value === 'number' ||
        typeof value === 'bigint' ||
        typeof value === 'boolean'

      if (isPrimitive) {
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
      let nodes: Node[] = []
      let committed = false
      let released = false
      const release = () => {
        if (released) return
        released = true
        if (currentRoot === root) currentRoot = null
        if (currentNodes === nodes) currentNodes = []
        try {
          destroyRoot(root)
        } finally {
          removeNodes(nodes)
        }
      }
      try {
        const ownerDocument = root.ownerDocument ?? markerOwnerDocument
        const hydrationScopeHost =
          initialHydrating &&
          isHydratingActive() &&
          value !== null &&
          typeof value === 'object' &&
          !Array.isArray(value) &&
          typeof (value as FictVNode).type === 'function' &&
          marker.previousSibling?.nodeType === 1 &&
          (marker.previousSibling as Element).localName.toLowerCase() === 'fict-host' &&
          (marker.previousSibling as Element).hasAttribute('data-fict-host')
            ? marker.previousSibling
            : null
        const createValue = () => {
          if (isNodeLike(value, ownerDocument)) {
            return value
          }
          if (typeof value === 'function' && isReactive(value) && createFn) {
            return materializeArrayItems([value], createFn, ownerDocument)
          }
          if (Array.isArray(value)) {
            if (value.every(v => isNodeLike(v, ownerDocument))) {
              return value as Node[]
            }
            if (createFn) {
              return materializeArrayItems(value, createFn, ownerDocument)
            }
            return ownerDocument.createTextNode(String(value))
          }
          return createFn ? createFn(value) : ownerDocument.createTextNode(String(value))
        }

        let newNode: Node | Node[]
        if (hydrationScopeHost && parentNode) {
          newNode = withHydrationRange(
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
    const root = currentRoot
    const nodes = currentNodes
    currentRoot = null
    currentNodes = []
    try {
      if (root) destroyRoot(root)
    } finally {
      removeNodes(nodes)
      if (ownsMarker) {
        marker.parentNode?.removeChild(marker)
      }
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

  const collectBetween = (): Node[] => {
    const nodes: Node[] = []
    let cursor = start.nextSibling
    while (cursor && cursor !== end) {
      nodes.push(cursor)
      cursor = cursor.nextSibling
    }
    return nodes
  }

  const clearCurrentNodes = () => {
    const root = currentRoot
    const nodes = currentNodes
    currentRoot = null
    currentNodes = []
    try {
      if (root) destroyRoot(root)
    } finally {
      removeNodes(nodes)
    }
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
      const isPrimitive =
        value == null ||
        value === false ||
        typeof value === 'string' ||
        typeof value === 'number' ||
        typeof value === 'bigint' ||
        typeof value === 'boolean'

      if (isPrimitive) {
        destroyRoot(root)
        if (initialHydrating && isHydratingActive() && parentNode) {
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
        try {
          destroyRoot(root)
        } finally {
          removeNodes(ownedNodes)
        }
      }
      try {
        let newNode: Node | Node[] = undefined as unknown as Node | Node[]
        const ownerDocument = parentNode?.ownerDocument ?? markerOwnerDocument
        const createValue = () => {
          if (isNodeLike(value, ownerDocument)) {
            return value
          }
          if (typeof value === 'function' && isReactive(value) && createElementFn) {
            return materializeArrayItems([value], createElementFn, ownerDocument)
          }
          if (Array.isArray(value)) {
            if (value.every(v => isNodeLike(v, ownerDocument))) {
              return value as Node[]
            }
            if (createElementFn) {
              return materializeArrayItems(value, createElementFn, ownerDocument)
            }
            return ownerDocument.createTextNode(String(value))
          }
          return createElementFn
            ? createElementFn(value)
            : ownerDocument.createTextNode(String(value))
        }

        if (initialHydrating && isHydratingActive() && parentNode) {
          withHydrationRange(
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
    try {
      if (root) destroyRoot(root)
    } finally {
      removeNodes(nodes)
    }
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
        const resolve = (node: FictNode, ancestors: Set<() => unknown>): FictNode => {
          if (isReactive(node)) {
            if (ancestors.has(node)) return null
            const next = new Set(ancestors)
            next.add(node)
            return resolve(node() as FictNode, next)
          }
          return Array.isArray(node) ? node.map(child => resolve(child, ancestors)) : node
        }
        const evaluate = () => {
          const value = resolve(getValue(), new Set())
          if (disposed || isRootDisposed(hostRoot)) return
          work.plan = untrack(() => reconciler.prepare(value))
        }
        if (initializingHydration && hydration) {
          // Helpers may claim DOM during evaluation; keep evaluation and instance
          // preparation in one hydration cursor, without moving claimed nodes.
          withHydrationRange(hydration.start.nextSibling, marker, ownerDocument, () =>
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
  registerRootCleanup(cleanup)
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
  const e = (doc[$$EVENTS] as Set<string>) || (doc[$$EVENTS] = new Set<string>())
  for (let i = 0, l = eventNames.length; i < l; i++) {
    const name = eventNames[i]!
    if (!e.has(name)) {
      e.add(name)
      doc.addEventListener(name, globalEventHandler)
    }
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
  const key = `$$${e.type}` as const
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
          callEventHandler(
            handler,
            e,
            node,
            hasData ? resolvedNodeData : undefined,
            false,
            false,
            hasData,
          )
        } else if (Array.isArray(handler)) {
          const tuple = handler as EventHandlerTuple
          const tupleHandler = resolveEventHandlerValue(
            tuple[0] as EventListenerOrEventListenerObject | null | undefined,
          )
          const tupleHasData = tuple.length > 1
          const tupleData = tupleHasData ? resolveEventData(tuple[1], e) : undefined
          const tupleMarker = tuple[2]
          callEventHandler(
            tupleHandler,
            e,
            node,
            tupleData,
            tupleMarker === DELEGATED_DATA_ONLY_MARKER ||
              tupleMarker === DELEGATED_DATA_PLAIN_MARKER,
            tupleMarker === DELEGATED_DATA_PLAIN_MARKER,
            tupleHasData,
          )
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
  if (delegate) {
    const key = `$$${name}`
    const dataKey = `${key}Data`
    const host = node as unknown as Record<string, unknown>
    const rootRef = getCurrentRoot()
    if (!handler) {
      host[key] = undefined
      host[dataKey] = undefined
      return
    }

    delegateEvents([name], resolveDelegationDocument(node, rootRef))
    const wrapped = createEventInvoker(name, handler, node, rootRef)
    host[key] = wrapped
    host[dataKey] = undefined
    ownEventCleanup(rootRef, node, key, () => {
      if (host[key] !== wrapped) return
      host[key] = undefined
      host[dataKey] = undefined
    })
    return
  }

  const rootRef = getCurrentRoot()
  if (!handler) {
    removeStoredEventListener(node, name, options)
    return
  }
  const key = getEventListenerStoreKey(name, options)
  removeStoredEventListener(node, name, options)
  const wrapped = createEventInvoker(name, handler, node, rootRef)
  node.addEventListener(name, wrapped, options)
  getStoredEventListenerStore(node).set(key, {
    listener: wrapped,
    handler,
    owner: rootRef,
    options,
  })
  ownEventCleanup(rootRef, node, key, () => removeStoredEventListener(node, name, options, wrapped))
}

function ownEventCleanup(
  owner: RootContext | undefined,
  node: Element,
  key: string,
  cleanup: Cleanup,
): void {
  if (!owner) return
  let nodes = eventCleanups.get(owner)
  if (!nodes) {
    nodes = new WeakMap()
    eventCleanups.set(owner, nodes)
  }
  let listeners = nodes.get(node)
  if (!listeners) {
    listeners = new Map()
    nodes.set(node, listeners)
  }
  const registered = listeners.has(key)
  listeners.set(key, cleanup)
  if (!registered) {
    registerRootCleanup(() => {
      const release = listeners.get(key)
      listeners.delete(key)
      release?.()
    })
  }
}

function assignEventListener(
  node: Element,
  name: string,
  handler: EventListenerOrEventListenerObject | EventHandlerTuple | null | undefined,
  delegate: boolean,
  options?: boolean | AddEventListenerOptions,
): void {
  if (!delegate && handler) {
    const current = getStoredEventListenerStore(node).get(getEventListenerStoreKey(name, options))
    // A declarative once listener stays consumed until its handler or owner changes.
    if (current?.handler === handler && current.owner === getCurrentRoot()) return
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

function getStoredEventListenerStore(node: Element): EventListenerStore {
  const host = node as unknown as {
    [EVENT_LISTENER_CACHE]?: EventListenerStore
  }
  if (!host[EVENT_LISTENER_CACHE]) {
    host[EVENT_LISTENER_CACHE] = new Map<string, StoredEventListener>()
  }
  return host[EVENT_LISTENER_CACHE]!
}

function getEventListenerStoreKey(
  name: string,
  options?: boolean | AddEventListenerOptions,
): string {
  const capture = typeof options === 'boolean' ? options : options?.capture === true
  const passive = typeof options === 'object' && options?.passive === true
  const once = typeof options === 'object' && options?.once === true
  return `${name}:${capture ? 1 : 0}:${passive ? 1 : 0}:${once ? 1 : 0}`
}

function removeStoredEventListener(
  node: Element,
  name: string,
  options?: boolean | AddEventListenerOptions,
  expectedListener?: EventListener,
): void {
  const host = node as unknown as {
    [EVENT_LISTENER_CACHE]?: EventListenerStore
  }
  const store = host[EVENT_LISTENER_CACHE]
  if (!store) return

  const entry = store.get(getEventListenerStoreKey(name, options))
  if (!entry) return
  if (expectedListener && entry.listener !== expectedListener) return

  node.removeEventListener(name, entry.listener, entry.options)
  store.delete(getEventListenerStoreKey(name, options))
  if (store.size === 0) {
    delete host[EVENT_LISTENER_CACHE]
  }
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

function resolveEventHandlerValue(
  value: EventListenerOrEventListenerObject | null | undefined,
): EventListenerOrEventListenerObject | null | undefined {
  if (isStrictlyReactive(value)) {
    return (value as () => EventListenerOrEventListenerObject | null | undefined)()
  }
  return value
}

function createEventInvoker(
  eventName: string,
  handler: EventListenerOrEventListenerObject | EventHandlerTuple | null | undefined,
  node: Element,
  rootRef: RootContext | undefined,
): EventListener {
  return (event: Event) =>
    withRootContext(rootRef, () =>
      runOutsideComponentRender(() => {
        try {
          // A reactive handler can select either a callback or a data tuple.
          // Resolve it at dispatch time before deciding how to invoke it.
          const current = isStrictlyReactive(handler)
            ? (
                handler as () =>
                  | EventListenerOrEventListenerObject
                  | EventHandlerTuple
                  | null
                  | undefined
              )()
            : handler
          if (Array.isArray(current)) {
            const resolvedHandler = resolveEventHandlerValue(
              current[0] as EventListenerOrEventListenerObject | null | undefined,
            )
            const hasData = current.length > 1
            const data = hasData ? resolveEventData(current[1], event) : undefined
            callEventHandler(
              resolvedHandler,
              event,
              node,
              data,
              current[2] === DELEGATED_DATA_ONLY_MARKER ||
                current[2] === DELEGATED_DATA_PLAIN_MARKER,
              current[2] === DELEGATED_DATA_PLAIN_MARKER,
              hasData,
            )
            return
          }

          callEventHandler(current, event, node)
        } catch (err) {
          if (
            handleError(err, { source: 'event', eventName }, getEventErrorRoot(node) ?? rootRef)
          ) {
            return
          }
          throw err
        }
      }),
    )
}

// ============================================================================
// Event Binding
// ============================================================================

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
  if (!handler) return () => {}

  // Optimization: Global Event Delegation
  // If the event is delegatable and no options were provided,
  // we attach the handler to the element property and rely on the global listener.
  const shouldDelegate = options == null && DelegatedEvents.has(eventName)
  if (shouldDelegate) {
    addEventListener(el, eventName, handler, true)

    // Cleanup: remove property (no effect needed for static or reactive)
    return () => {
      addEventListener(el, eventName, null, true)
    }
  }

  addEventListener(
    el,
    eventName,
    handler as EventListenerOrEventListenerObject | null | undefined,
    false,
    options,
  )
  const cleanup = () => removeStoredEventListener(el, eventName, options)
  return cleanup
}

// ============================================================================
// Ref Binding
// ============================================================================

const refCounts = new WeakMap<Element, Map<unknown, number>>()

function applyRefValue(refValue: unknown, el: Element, attached: boolean): void {
  if (refValue == null) return
  let refs = refCounts.get(el)
  if (!refs) refCounts.set(el, (refs = new Map()))
  const count = refs.get(refValue) ?? 0
  if (attached) {
    refs.set(refValue, count + 1)
    if (count) return
  } else {
    if (count > 1) {
      refs.set(refValue, count - 1)
      return
    }
    refs.delete(refValue)
  }
  const value = attached ? el : null
  runOutsideComponentRender(() => {
    if (typeof refValue === 'function') {
      ;(refValue as (el: Element | null) => void)(value)
    } else if (typeof refValue === 'object' && 'current' in refValue) {
      ;(refValue as { current: Element | null }).current = value
    }
  })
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
  let currentRef: unknown

  const clearCurrentRef = () => {
    if (currentRef == null) return
    if (currentRefApplied) {
      applyRefValue(currentRef, el, false)
    }
    currentRef = undefined
    currentRefApplied = false
  }

  let currentRefApplied = false

  const syncRef = (nextRef: unknown) => {
    if (nextRef === currentRef) return
    clearCurrentRef()
    currentRef = nextRef
    const applyCurrentRef = () => {
      if (currentRef !== nextRef || currentRefApplied) return
      applyRefValue(nextRef, el, true)
      currentRefApplied = true
    }
    if (!queueDeferredRefAssignment(applyCurrentRef)) {
      applyCurrentRef()
    }
  }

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
  let currentRef: unknown

  const clearCurrentRef = () => {
    if (currentRef == null) return
    applyRefValue(currentRef, node, false)
    currentRef = undefined
  }

  const syncRef = (nextRef: unknown) => {
    if (nextRef === currentRef) return
    clearCurrentRef()
    currentRef = nextRef
    applyRefValue(currentRef, node, true)
  }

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
    registeredCleanup: false,
    value: (next?: unknown) => {
      valueSignal(next)
      syncRef(resolveAssignedRefValue(next))
    },
  }
}

function bindAssignedChildren(
  node: Element,
  getValue: () => FictNode,
  createElementFn?: CreateElementFn,
): Cleanup {
  const hostRoot = getCurrentRoot()
  const createFn = createElementFn ?? registeredCreateElement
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
    try {
      if (root) destroyRoot(root)
    } finally {
      removeNodes(nodes)
    }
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

    if (initialHydrating && isHydratingActive()) {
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
      const root = createRootContext(hostRoot)
      configureRootForDOMParent(root, node, node.ownerDocument ?? document)
      const evaluationRoot = pushRoot(root)
      let value: FictNode
      try {
        value = getValue()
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
      const isPrimitive =
        value == null ||
        value === false ||
        typeof value === 'string' ||
        typeof value === 'number' ||
        typeof value === 'bigint' ||
        typeof value === 'boolean'

      if (isPrimitive) {
        destroyRoot(root)
        const textValue = value == null || typeof value === 'boolean' ? '' : String(value)
        const shouldInsert = value != null && typeof value !== 'boolean'
        setTextNode(textValue, shouldInsert)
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
      let released = false
      const release = () => {
        if (released) return
        released = true
        if (currentRoot === root) currentRoot = null
        if (currentNodes === ownedNodes) currentNodes = []
        try {
          destroyRoot(root)
        } finally {
          removeNodes(ownedNodes)
        }
      }
      try {
        const ownerDocument = root.ownerDocument ?? document
        const createValue = () => {
          if (isNodeLike(value, ownerDocument)) {
            return value
          }
          if (typeof value === 'function' && isReactive(value) && createFn) {
            return materializeArrayItems([value], createFn, ownerDocument)
          }
          if (Array.isArray(value)) {
            if (value.every(v => isNodeLike(v, ownerDocument))) {
              return value as Node[]
            }
            if (createFn) {
              return materializeArrayItems(value, createFn, ownerDocument)
            }
            return ownerDocument.createTextNode(String(value))
          }
          return createFn ? createFn(value) : ownerDocument.createTextNode(String(value))
        }

        const newNode =
          initialHydrating && isHydratingActive()
            ? withHydration(node, () => untrack(createValue))
            : untrack(createValue)

        nodes = toNodeArray(newNode, ownerDocument)
        ownedNodes = nodes
        if (disposed || isRootDisposed(root) || isRootDisposed(hostRoot)) {
          release()
          return
        }
        if (root.suspended && !root.graphSuspended) {
          if (initialHydrating) {
            currentNodes = collectCurrentChildren()
            ownedNodes = []
            initialHydrating = false
          }
          release()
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
        syncSelectValue(node)
        ownedNodes = currentHydratedNodes ?? nodes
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
          currentNodes = collectCurrentChildren()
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
    try {
      if (root) destroyRoot(root)
    } finally {
      removeNodes(nodes)
    }
    throw error
  }

  return () => {
    if (disposed) return
    disposed = true
    try {
      dispose()
    } finally {
      clearCurrentNodes()
    }
  }
}

function updateChildrenBinding(
  node: Element,
  value: FictNode | undefined,
  createElementFn?: CreateElementFn,
): void {
  const host = node as {
    [CHILDREN_BINDING_CACHE]?: ChildrenBindingState
  }
  const createFn = createElementFn ?? registeredCreateElement
  const owner = getCurrentRoot()
  let state = host[CHILDREN_BINDING_CACHE]

  if (state && state.owner !== owner) {
    state.cleanup?.()
    state.cleanup = undefined
    delete host[CHILDREN_BINDING_CACHE]
    state = undefined
  }

  if (!state) {
    const valueSignal = signal<FictNode | undefined>(value)
    const cleanup = untrack(() =>
      bindAssignedChildren(
        node,
        () => resolveAssignedChildrenValue(valueSignal() as FictNode | undefined),
        createFn,
      ),
    )
    const nextState: ChildrenBindingState = {
      cleanup,
      owner,
      value: valueSignal,
    }
    state = nextState
    host[CHILDREN_BINDING_CACHE] = nextState
    registerRootCleanup(() => {
      state?.cleanup?.()
      if (state) {
        state.cleanup = undefined
      }
      if (host[CHILDREN_BINDING_CACHE] === state) {
        delete host[CHILDREN_BINDING_CACHE]
      }
    })
    return
  }

  state.value(value)
}

function updateAssignedRefBinding(node: Element, value: unknown): void {
  const host = node as {
    [REF_ASSIGN_CACHE]?: AssignedRefState
  }
  const owner = getCurrentRoot()
  let state = host[REF_ASSIGN_CACHE]

  if (state && state.owner !== owner) {
    state.cleanup?.()
    state.cleanup = undefined
    delete host[REF_ASSIGN_CACHE]
    state = undefined
  }

  if (!state && value == null) {
    return
  }

  if (!state) {
    state = createAssignedRefState(node, owner, value)
    host[REF_ASSIGN_CACHE] = state
  }

  state.value?.(value)

  if (value == null) {
    if (!state.registeredCleanup) {
      state.cleanup?.()
      state.cleanup = undefined
      delete host[REF_ASSIGN_CACHE]
    }
    return
  }

  if (!state.registeredCleanup && getCurrentRoot()) {
    state.registeredCleanup = true
    registerRootCleanup(() => {
      state.cleanup?.()
      state.cleanup = undefined
      state.value = undefined
      if (host[REF_ASSIGN_CACHE] === state) {
        delete host[REF_ASSIGN_CACHE]
      }
    })
  }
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
    state.layers.splice(state.layers.indexOf(layer), 1)
    // A detached VNode's attributes still participate in browser default actions.
    if (retainAttributes) {
      state.retained = Object.keys(layer.props).filter(key =>
        node.hasAttribute(key.startsWith('attr:') ? key.slice(5) : key),
      )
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
  assign(node, props, namespace, false, state.prevProps, true, undefined, owners)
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
  props = props || {}
  const write = (prop: string, value: unknown) => {
    if (excludedProps?.has(prop)) return
    if (prop === 'children') {
      if (!skipChildren) {
        updateChildrenBinding(node, value as FictNode | undefined)
        prevProps.children = value
      }
    } else {
      prevProps[prop] = assignProp(node, prop, value, prevProps[prop], namespace, skipRef, props)
    }
  }
  for (const prop of Object.keys(prevProps)) {
    if (!propertyIsEnumerable.call(props, prop)) write(prop, prop === 'children' ? undefined : null)
  }
  for (const prop of Object.keys(props)) {
    if (owners) withRootContext(owners[prop], () => write(prop, props[prop]))
    else write(prop, props[prop])
  }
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
  if (prop === 'style') {
    applyStyle(node as Element & { style: CSSStyleDeclaration }, value, prev)
    return value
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
    const htmlValue = readDangerouslySetInnerHTML(value)
    if (htmlValue.found) {
      const nextHtml = isReactive(htmlValue.html) ? htmlValue.html() : htmlValue.html
      setProp(node, 'innerHTML', nextHtml)
    } else if (value == null && prev !== undefined) {
      setProp(node, 'innerHTML', '')
    }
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
    if (value == null) {
      removeStoredEventListener(node, eventName)
      assertValidDOMAttributeName(prop)
      node.removeAttribute(prop)
      return value
    }
    if (typeof value === 'string') {
      removeStoredEventListener(node, eventName)
      assertValidDOMAttributeName(prop)
      node.setAttribute(prop, value)
      return value
    }
    assertValidDOMAttributeName(prop)
    node.removeAttribute(prop)
    assignEventListener(
      node,
      eventName,
      value as EventListenerOrEventListenerObject | EventHandlerTuple | null | undefined,
      false,
    )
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
    assertValidDOMAttributeName(attributeName)
    if (value == null) node.removeAttribute(attributeName)
    else node.setAttribute(attributeName, String(value))
    syncFormAttribute(node, attributeName)
    return value
  }

  // Explicit boolean attribute: bool:name
  if (prop.slice(0, 5) === 'bool:') {
    const attributeName = prop.slice(5)
    assertValidDOMAttributeName(attributeName)
    if (value) node.setAttribute(attributeName, '')
    else node.removeAttribute(attributeName)
    return value
  }

  // Explicit property: prop:name
  if (prop.slice(0, 5) === 'prop:') {
    setElementProperty(node, prop.slice(5), value)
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
    const propAlias = isDev ? getPropAlias(prop, node.tagName) : undefined
    const isProperty = isDev
      ? Properties.has(prop)
      : prop in (node as unknown as Record<string, unknown>)
    const isChildProp = isDev
      ? ChildProperties.has(prop)
      : prop === 'innerHTML' ||
        prop === 'textContent' ||
        prop === 'innerText' ||
        prop === 'children'

    if (propAlias || isProperty || isChildProp || isCE) {
      const propName = propAlias || prop
      if (isCE && !isProperty && !isChildProp && !propAlias) {
        setCustomElementProp(node, propName, value)
        return value
      }
      const target = node as unknown as Record<string, unknown>
      const targetProp = propName
      if (
        target[targetProp] === value &&
        !(targetProp === 'value' && (isHTMLSelect(node) || node.localName === 'input'))
      )
        return value
      setElementProperty(node, targetProp, value)
      return value
    }
  }

  const namespaced = resolveNamespacedAttribute(prop)
  if (namespaced) {
    assertValidDOMAttributeName(namespaced.qualifiedName, true, namespaced.namespace)
    if (value == null) {
      if (node.hasAttributeNS(namespaced.namespace, namespaced.localName)) {
        node.removeAttributeNS(namespaced.namespace, namespaced.localName)
      }
    } else {
      const next = String(value)
      if (node.getAttributeNS(namespaced.namespace, namespaced.localName) !== next) {
        node.setAttributeNS(namespaced.namespace, namespaced.qualifiedName, next)
      }
    }
    return value
  }

  // Default: set as attribute
  const attrName = prop === 'htmlFor' ? 'for' : prop
  assertValidDOMAttributeName(attrName)
  if (value == null) {
    if (node.hasAttribute(attrName)) node.removeAttribute(attrName)
  } else {
    const next = String(value)
    if (node.getAttribute(attrName) !== next) node.setAttribute(attrName, next)
  }
  syncFormAttribute(node, attrName)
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
    try {
      if (root) destroyRoot(root)
    } finally {
      removeNodes(nodes)
    }
  }

  const collectBetween = (): Node[] => {
    const nodes: Node[] = []
    let cursor = startMarker.nextSibling
    while (cursor && cursor !== endMarker) {
      nodes.push(cursor)
      cursor = cursor.nextSibling
    }
    return nodes
  }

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

    if (initialHydrating && isHydratingActive()) {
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
        // Call render() INSIDE withHydrationRange so that template() and insertBetween
        // see the correct hydration context for the conditional content
        withHydrationRange(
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
  createElementFn: CreateElementFn | undefined = registeredCreateElement,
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
    try {
      if (root) destroyRoot(root)
    } finally {
      removeNodes(nodes)
    }
  }

  let dispose: Cleanup
  try {
    dispose = createRenderTransaction(() => {
      if (disposed) return
      // Create new content
      const root = createRootContext(parentRoot)
      configureRootForDOMParent(
        root,
        (marker.parentNode as (ParentNode & Node) | null) ?? container,
        marker.ownerDocument ?? container.ownerDocument ?? parentRoot?.ownerDocument ?? document,
      )
      const prev = pushRoot(root)
      deferRootRefAssignments(root)
      let nodes: Node[] = []
      let committed = false
      let released = false
      const release = () => {
        if (released) return
        released = true
        if (currentRoot === root) currentRoot = null
        if (currentNodes === nodes) currentNodes = []
        try {
          destroyRoot(root)
        } finally {
          removeNodes(nodes)
        }
      }
      try {
        const output = render()
        if (output != null && output !== false) {
          const el = untrack(() => create(output))
          nodes = toNodeArray(el, root.ownerDocument ?? markerOwnerDocument)
          clearCurrentContent()
          if (marker.parentNode) {
            nodes = insertNodesBefore(marker.parentNode as ParentNode & Node, nodes, marker)
          }
        } else clearCurrentContent()
        currentNodes = nodes
        currentRoot = root
        committed = true
      } catch (err) {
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
          flushDeferredRefAssignments(root)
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
    try {
      if (root) destroyRoot(root)
    } finally {
      removeNodes(nodes)
      marker.parentNode?.removeChild(marker)
    }
    throw error
  }

  // The portal's dispose function must be named so we can register it for cleanup
  const portalDispose = () => {
    if (disposed) return
    disposed = true
    try {
      dispose()
    } finally {
      try {
        clearCurrentContent()
      } finally {
        marker.parentNode?.removeChild(marker)
      }
    }
  }

  // Register the portal's cleanup with the parent component's root context
  // This ensures the portal is cleaned up when the parent unmounts
  // We use parentRoot (captured before createRenderEffect) to avoid registering
  // with the portal's internal root which would be destroyed separately
  if (parentRoot) {
    parentRoot.destroyCallbacks.push(portalDispose)
  }

  return {
    marker,
    dispose: portalDispose,
  }
}

// DOM utility functions are imported from './node-ops' to avoid duplication
