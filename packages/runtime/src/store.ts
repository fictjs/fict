import { isDev } from './environment'
import {
  signal,
  batch,
  createPropertySignal,
  getSignalSubscriber,
  untrack,
  type SignalAccessor,
} from './signal'
import { type PropertySignals, signalsFor } from './store-tracking'

// The marker belongs to the proxy itself. Inheriting it would unwrap a
// child record to its prototype and redirect writes to the wrong object.
const PROXY = /* @__PURE__ */ Symbol('fict:store-proxy')
const TARGET = /* @__PURE__ */ Symbol('fict:store-target')
const ITERATE_KEY = /* @__PURE__ */ Symbol('fict:iterate')

// ============================================================================
// Store (Deep Proxy)
// ============================================================================

export type Store<T> = T

/**
 * Create a Store: a reactive proxy that allows fine-grained access and mutation.
 *
 * @param initialValue - The initial state object
 * @returns [store, setStore]
 */
export function createStore<T extends object>(
  initialValue: T,
): [Store<T>, (fn: (state: T) => void | T) => void] {
  const unwrapped = unwrap(initialValue)
  const wrapped = wrap(unwrapped)

  function setStore(fn: (state: T) => void | T) {
    batch(() => {
      const result = fn(wrapped)
      if (result !== undefined) {
        reconcile(wrapped, result)
      }
    })
  }

  return [wrapped, setStore]
}

// Map of target object -> Proxy
const proxyCache = new WeakMap<object, unknown>()
const signalCache = new WeakMap<object, PropertySignals<unknown>>()
const presenceSignalCache = new WeakMap<object, PropertySignals<boolean>>()
// Descriptor reflection must not evaluate getters or share value equality.
const descriptorSignalCache = new WeakMap<object, PropertySignals<PropertyDescriptor | undefined>>()

// Normally only live readers need a version. DevTools can edit the signal
// and observe its value across subscriptions, so keep its counter separate.
const devIterationVersions = isDev ? new WeakMap<object, number>() : undefined

function isArrayIndexKey(prop: string | symbol): prop is string {
  if (typeof prop !== 'string') return false
  const index = Number(prop)
  return Number.isInteger(index) && index >= 0 && String(index) === prop
}

function enumerableOwnKeys(value: object): (string | symbol)[] {
  const keys: (string | symbol)[] = Object.keys(value)
  for (const key of Object.getOwnPropertySymbols(value)) {
    if (Object.prototype.propertyIsEnumerable.call(value, key)) {
      keys.push(key)
    }
  }
  return keys
}

function getPropertyDescriptor(
  target: object,
  prop: string | symbol,
): PropertyDescriptor | undefined {
  // Keep the captured prototype walk off the common own-property path.
  return Reflect.getOwnPropertyDescriptor(target, prop) ?? inheritedPropertyDescriptor(target, prop)
}

function inheritedPropertyDescriptor(
  target: object,
  prop: string | symbol,
): PropertyDescriptor | undefined {
  // An inherited descriptor lookup may enter another store's proxy. This
  // bookkeeping must not subscribe a writer to changes on the prototype.
  return untrack(() => {
    let current: object | null = Object.getPrototypeOf(target)
    while (current) {
      const descriptor = Reflect.getOwnPropertyDescriptor(current, prop)
      if (descriptor) return descriptor
      current = Object.getPrototypeOf(current)
    }
    return undefined
  })
}

function mustReturnExactDataValue(descriptor: PropertyDescriptor | undefined): boolean {
  return descriptor?.configurable === false && descriptor.writable === false
}

function descriptorShapeChanged(
  before: PropertyDescriptor | undefined,
  after: PropertyDescriptor | undefined,
): boolean {
  if (!before || !after) return before !== after
  if (before.enumerable !== after.enumerable || before.configurable !== after.configurable) {
    return true
  }
  const beforeIsData = 'value' in before
  const afterIsData = 'value' in after
  if (beforeIsData !== afterIsData) return true
  if (beforeIsData && afterIsData) return before.writable !== after.writable
  return before.get !== after.get || before.set !== after.set
}

function descriptorContentChanged(
  before: PropertyDescriptor | undefined,
  after: PropertyDescriptor | undefined,
): boolean {
  if (descriptorShapeChanged(before, after)) return true
  if (!before || !after) return false
  if ('value' in before && 'value' in after) return !Object.is(before.value, after.value)
  return false
}

type ReactiveCollection =
  | Map<unknown, unknown>
  | Set<unknown>
  | WeakMap<object, unknown>
  | WeakSet<object>

function isCollection(value: object): value is ReactiveCollection {
  return (
    value instanceof Map ||
    value instanceof Set ||
    value instanceof WeakMap ||
    value instanceof WeakSet
  )
}

const internalSlotGlobalConstructors = [
  'URL',
  'URLSearchParams',
  'Blob',
  'File',
  'FileList',
  'FormData',
  'Headers',
  'Request',
  'Response',
  'AbortController',
  'AbortSignal',
  'DOMException',
  'EventTarget',
  'Event',
  'Node',
  'Document',
  'Element',
  'Window',
] as const

function isInstanceOfGlobal(value: object, name: (typeof internalSlotGlobalConstructors)[number]) {
  const ctor = (globalThis as Record<string, unknown>)[name]
  if (typeof ctor !== 'function') return false
  try {
    return value instanceof (ctor as new (...args: never[]) => object)
  } catch {
    return false
  }
}

// Objects whose methods depend on internal slots cannot go through the
// generic deep proxy: their methods would be invoked with the proxy as
// `this` and throw "called on incompatible receiver". They are returned
// raw; property-level tracking on the parent still notifies on replacement.
function hasInternalSlots(value: object): boolean {
  if (
    value instanceof Date ||
    value instanceof RegExp ||
    value instanceof Promise ||
    value instanceof Error ||
    value instanceof ArrayBuffer ||
    ArrayBuffer.isView(value)
  ) {
    return true
  }

  for (let i = 0; i < internalSlotGlobalConstructors.length; i++) {
    if (isInstanceOfGlobal(value, internalSlotGlobalConstructors[i]!)) return true
  }

  return false
}

type BuiltinKind = 'collection' | 'raw'
let builtinConstructorSources: Map<string, BuiltinKind> | undefined
const functionToString = Function.prototype.toString

function getBuiltinConstructorSources(): Map<string, BuiltinKind> {
  if (builtinConstructorSources) return builtinConstructorSources
  const sources = new Map<string, BuiltinKind>()
  for (const ctor of [Map, Set, WeakMap, WeakSet]) {
    sources.set(functionToString.call(ctor), 'collection')
  }
  for (const name of [
    'Date',
    'RegExp',
    'Promise',
    'Error',
    'ArrayBuffer',
    'SharedArrayBuffer',
    'Number',
    'String',
    'Boolean',
    'BigInt',
    'Symbol',
    ...internalSlotGlobalConstructors,
  ]) {
    const ctor = (globalThis as Record<string, unknown>)[name]
    if (typeof ctor !== 'function') continue
    const source = functionToString.call(ctor)
    if (source.includes('[native code]')) sources.set(source, 'raw')
  }
  builtinConstructorSources = sources
  return sources
}

// instanceof is realm-specific. Match native constructors on the prototype
// chain when the local checks miss, without invoking constructor or
// Symbol.toStringTag getters on user objects. Arrays remain deeply reactive.
function getBuiltinKind(value: object): BuiltinKind | undefined {
  if (Array.isArray(value)) return undefined
  let prototype = Reflect.getPrototypeOf(value)
  while (prototype && prototype !== Object.prototype) {
    const descriptor = Reflect.getOwnPropertyDescriptor(prototype, 'constructor')
    if (descriptor && 'value' in descriptor && typeof descriptor.value === 'function') {
      const source = functionToString.call(descriptor.value)
      if (source.includes('[native code]')) {
        const kind = getBuiltinConstructorSources().get(source)
        if (kind) return kind
      }
    }
    prototype = Reflect.getPrototypeOf(prototype)
  }
  return undefined
}

const collectionMutators = new Set(['set', 'add', 'delete', 'clear'])

/**
 * Coarse-grained reactive wrapper for Map/Set/WeakMap/WeakSet: methods are
 * dispatched against the raw target (proxies cannot carry collection
 * internal slots), reads subscribe to a per-collection version, and any
 * mutation bumps it. Values read out of collections are returned raw.
 */
const collectionTraps: ProxyHandler<object> = {
  get(t, prop) {
    if (prop === PROXY) return proxyCache.get(t)
    if (prop === TARGET) return t
    if (prop === 'size') {
      track(t, ITERATE_KEY)
      return Reflect.get(t, 'size', t)
    }
    const value = Reflect.get(t, prop, t)
    if (typeof value !== 'function') {
      track(t, prop, value)
      return value
    }
    if (collectionMutators.has(prop as string)) {
      return function (this: unknown, ...args: unknown[]) {
        const result = (value as (...inner: unknown[]) => unknown).apply(t, args)
        // delete() returning false removed nothing; skip the notification.
        if (prop !== 'delete' || result === true) {
          trigger(t, ITERATE_KEY)
        }
        return result === t ? proxyCache.get(t) : result
      }
    }
    return function (this: unknown, ...args: unknown[]) {
      track(t, ITERATE_KEY)
      const result = (value as (...inner: unknown[]) => unknown).apply(t, args)
      return result === t ? proxyCache.get(t) : result
    }
  },
}

// The cache establishes the proxy identity before any trap can run.
// Only stores that inherit from another proxy must track shadowing.
interface RecordHandler extends ProxyHandler<object> {
  readonly inherited: boolean
}
const recordTraps: RecordHandler = {
  inherited: false,
  get(target, prop, receiver) {
    if (prop === PROXY) return proxyCache.get(target)
    if (prop === TARGET) return target
    if (this.inherited) trackPresence(target, prop)

    let value: unknown
    try {
      value = Reflect.get(target, prop, receiver)
    } catch (error) {
      // A caught accessor error still depends on the property. Seed with a
      // distinct token so even a replacement with undefined can retry.
      track(target, prop, {})
      throw error
    }
    track(target, prop, value)

    // Recursively wrap objects
    if (
      value !== null &&
      typeof value === 'object' &&
      mustReturnExactDataValue(Reflect.getOwnPropertyDescriptor(target, prop))
    ) {
      return value
    }
    return wrap(value)
  },
  has(target, prop) {
    const result = Reflect.has(target, prop)
    trackPresence(target, prop, result)
    return result
  },
  ownKeys(target) {
    track(target, ITERATE_KEY)
    return Reflect.ownKeys(target)
  },
  getOwnPropertyDescriptor(target, prop) {
    const descriptor = Reflect.getOwnPropertyDescriptor(target, prop)
    trackDescriptor(target, prop, descriptor)
    return descriptor
  },
  set(target, prop, value, receiver) {
    if (prop === PROXY || prop === TARGET) return false

    // Ordinary writes notify through the receiver's defineProperty trap,
    // even when a setter replaces itself and then throws. Only a completed
    // setter may require an extra invalidation for hidden state.
    // Do not track Reflect.set's implicit descriptor read.
    const setter = getPropertyDescriptor(target, prop)?.set
    const result = untrack(() => Reflect.set(target, prop, value, receiver))
    if (setter && result) invalidateProperty(target, prop)
    return result
  },
  defineProperty(target, prop, descriptor) {
    const oldLength = Array.isArray(target) ? target.length : undefined
    const oldDescriptor = Reflect.getOwnPropertyDescriptor(target, prop)
    const result = Reflect.defineProperty(target, prop, descriptor)
    // ArraySetLength can fail after changing only writable, even when no
    // index was removed. Compare the final descriptor in either case.
    if (!result && !(Array.isArray(target) && prop === 'length')) return false

    const nextDescriptor = Reflect.getOwnPropertyDescriptor(target, prop)
    if (!descriptorContentChanged(oldDescriptor, nextDescriptor)) return result
    // Locking an object-valued property forces the proxy to expose the
    // raw object even when the stored reference did not change.
    if (
      nextDescriptor &&
      (!('value' in nextDescriptor) ||
        (mustReturnExactDataValue(nextDescriptor) && proxyCache.has(nextDescriptor.value)))
    ) {
      invalidateProperty(target, prop)
    } else trigger(target, prop, nextDescriptor?.value)
    triggerPresence(target, prop)
    triggerDescriptor(target, prop)

    if (descriptorShapeChanged(oldDescriptor, nextDescriptor)) {
      trigger(target, ITERATE_KEY)
    }

    if (Array.isArray(target)) {
      if (target.length !== oldLength) {
        trigger(target, 'length', target.length)
        triggerDescriptor(target, 'length')
      }
      if (prop === 'length' && typeof oldLength === 'number' && target.length < oldLength) {
        triggerTruncatedProperties(target, target.length, oldLength)
        trigger(target, ITERATE_KEY)
      }
    }

    return result
  },
  deleteProperty(target, prop) {
    const hadKey = Object.prototype.hasOwnProperty.call(target, prop)
    const result = Reflect.deleteProperty(target, prop)
    if (result && hadKey) {
      triggerRemovedValue(target, prop)
      triggerPresence(target, prop)
      triggerDescriptor(target, prop)
      trigger(target, ITERATE_KEY)
    }
    return result
  },
}

// Defer the spread so bundlers can discard all traps when a consumer
// imports only the session helpers from the same generated chunk.
let inheritedTraps: RecordHandler | undefined

function wrap<T>(value: T): T {
  if (value === null || typeof value !== 'object') return value
  const proxyOwner = Reflect.get(value, PROXY)
  if (proxyOwner === value) return value

  const cached = proxyCache.get(value)
  if (cached) return cached as T

  const builtinKind = isCollection(value)
    ? 'collection'
    : hasInternalSlots(value)
      ? 'raw'
      : getBuiltinKind(value)
  // Prototype checks can run a user proxy's getPrototypeOf trap and
  // recursively wrap this same value. Keep the proxy already handed out.
  const createdDuringCheck = proxyCache.get(value)
  if (createdDuringCheck) return createdDuringCheck as T

  if (builtinKind === 'raw') return value

  const handler =
    builtinKind === 'collection'
      ? collectionTraps
      : proxyOwner
        ? (inheritedTraps ??= { ...recordTraps, inherited: true })
        : recordTraps
  const proxy = new Proxy(value, handler)
  proxyCache.set(value, proxy)
  return proxy as T
}

function unwrap<T>(value: T): T {
  if (value && typeof value === 'object' && isStoreProxy(value)) {
    return Reflect.get(value, TARGET) as T
  }
  return value
}

export function isStoreProxy(value: unknown): boolean {
  return value !== null && typeof value === 'object' && Reflect.get(value, PROXY) === value
}

export function unwrapStore<T>(value: T): T {
  return unwrap(value)
}

function track(target: object, prop: string | symbol, initialValue?: unknown) {
  // Avoid allocating per-property signals when no reactive subscriber is active.
  if (!getSignalSubscriber()) return

  const signals = signalsFor(signalCache, target)
  let s = signals.get(prop)
  if (!s) {
    // A getter may change through another property. Its first sample is
    // not an equality baseline for a later data descriptor.
    const initial =
      prop === ITERATE_KEY
        ? (devIterationVersions?.get(target) ?? 0)
        : getPropertyDescriptor(target, prop)?.get
          ? {}
          : initialValue
    s = createPropertySignal(signals, prop, initial)
  }
  s?.signal() // subscribe
}

// Prototype stores supply their own dependencies. An own key can hide
// or expose them without changing the effective value or the result of in.
function trackedPresence(target: object, prop: string | symbol, present?: boolean): boolean {
  return Reflect.get(target, PROXY)
    ? Object.prototype.hasOwnProperty.call(target, prop)
    : (present ?? Reflect.has(target, prop))
}

function trackPresence(target: object, prop: string | symbol, initialValue?: boolean) {
  // Keep presence tracking as lazy as ordinary property tracking.
  if (!getSignalSubscriber()) return

  const signals = signalsFor(presenceSignalCache, target)
  let s = signals.get(prop)
  if (!s) {
    s = createPropertySignal(signals, prop, trackedPresence(target, prop, initialValue))
  }
  s?.signal()
}

function triggerPresence(target: object, prop: string | symbol) {
  presenceSignalCache.get(target)?.get(prop)?.signal(trackedPresence(target, prop))
}

function sameDescriptor(
  a: PropertyDescriptor | undefined,
  b: PropertyDescriptor | undefined,
): boolean {
  return !descriptorContentChanged(a, b)
}

function trackDescriptor(
  target: object,
  prop: string | symbol,
  descriptor: PropertyDescriptor | undefined,
) {
  if (!getSignalSubscriber()) return
  const signals = signalsFor(descriptorSignalCache, target)
  let s = signals.get(prop)
  if (!s) {
    s = createPropertySignal(signals, prop, descriptor, sameDescriptor)
  }
  s?.signal()
}

function triggerDescriptor(target: object, prop: string | symbol) {
  const s = descriptorSignalCache.get(target)?.get(prop)
  s?.signal(Reflect.getOwnPropertyDescriptor(target, prop))
}

function triggerRemovedValue(target: object, prop: string | symbol) {
  const value = signalCache.get(target)?.get(prop)
  if (!value) return
  // A removed own key may reveal an inherited property. Never invoke a
  // newly visible getter as part of a write, especially with a raw receiver.
  const descriptor = getPropertyDescriptor(target, prop)
  if (descriptor && !('value' in descriptor)) invalidateProperty(target, prop)
  else value.signal(descriptor?.value)
}

function triggerTruncatedProperties(target: object, nextLength: number, oldLength: number) {
  const removed = (key: string | symbol) =>
    isArrayIndexKey(key) && Number(key) >= nextLength && Number(key) < oldLength
  for (const key of signalCache.get(target)?.keys() ?? []) {
    if (removed(key)) triggerRemovedValue(target, key)
  }
  for (const key of presenceSignalCache.get(target)?.keys() ?? []) {
    if (removed(key)) triggerPresence(target, key)
  }
  for (const key of descriptorSignalCache.get(target)?.keys() ?? []) {
    if (removed(key)) triggerDescriptor(target, key)
  }
}

function invalidateProperty(target: object, prop: string | symbol) {
  const s = signalCache.get(target)?.get(prop)
  // Property signals carry change tokens; actual reads always use Reflect.get.
  // A fresh token also covers repeated assignments with the same setter input.
  s?.signal({})
}

function trigger(target: object, prop: string | symbol, nextValue?: unknown) {
  // Use the committed value from the writer. Never evaluate a getter here.
  const s = signalCache.get(target)?.get(prop)
  if (!s) return
  if (prop === ITERATE_KEY) {
    // Use the latest pending version even across several writes in one batch.
    const previous = devIterationVersions
      ? (devIterationVersions.get(target) ?? 0)
      : (s.pendingValue as number)
    const version = previous + 1
    devIterationVersions?.set(target, version)
    s.signal(version)
  } else {
    s.signal(nextValue)
  }
}

function isPlainObject(value: object): boolean {
  const proto = Object.getPrototypeOf(value)
  return proto === Object.prototype || proto === null
}

function isReconcilableObject(value: unknown): value is object {
  if (value === null || typeof value !== 'object') return false
  const raw = unwrap(value as object)
  return Array.isArray(raw) || isPlainObject(raw)
}

function canReconcileNestedValues(current: unknown, next: unknown): current is object {
  if (!isReconcilableObject(current) || !isReconcilableObject(next)) return false
  const currentRaw = unwrap(current as object)
  const nextRaw = unwrap(next as object)
  return Array.isArray(currentRaw) === Array.isArray(nextRaw)
}

/**
 * Reconcile a store path with a new value (recursive structural diff)
 */
function reconcile(target: object, value: unknown, seenPairs?: WeakMap<object, WeakSet<object>>) {
  if (target === value) return
  if (value === null || typeof value !== 'object') {
    throw new Error(
      `[Fict] Cannot replace store with primitive value: ${String(
        value,
      )}. setStore should return an object/array to merge.`,
    )
  }

  const realTarget = unwrap(target)
  const realValue = unwrap(value)
  const seen = seenPairs ?? new WeakMap<object, WeakSet<object>>()
  let visitedValues = seen.get(realTarget)
  if (!visitedValues) {
    visitedValues = new WeakSet<object>()
    seen.set(realTarget, visitedValues)
  }
  if (visitedValues.has(realValue)) return
  visitedValues.add(realValue)

  const keys = new Set([...enumerableOwnKeys(realTarget), ...enumerableOwnKeys(realValue)])
  for (const key of keys) {
    const rTarget = realTarget as Record<string | symbol, unknown>
    const rValue = realValue as Record<string | symbol, unknown>
    const hasCurrent = Object.prototype.hasOwnProperty.call(rTarget, key)
    const hasNext = Object.prototype.hasOwnProperty.call(rValue, key)
    const current = rTarget[key]
    const next = rValue[key]

    if (!hasNext && hasCurrent) {
      // deleted
      delete (target as Record<string | symbol, unknown>)[key] // Triggers proxy trap
    } else if (hasNext && (!hasCurrent || !Object.is(current, next))) {
      if (canReconcileNestedValues(current, next)) {
        reconcile((target as Record<string | symbol, unknown>)[key] as object, next, seen)
      } else {
        ;(target as Record<string | symbol, unknown>)[key] = next // Triggers proxy trap
      }
    }
  }

  // Fix array length if needed
  if (
    Array.isArray(realTarget) &&
    Array.isArray(realValue) &&
    realTarget.length !== realValue.length
  ) {
    ;(target as unknown as unknown[]).length = realValue.length
  }
}

// ============================================================================
// Diffing Signal (for List Items)
// ============================================================================

/**
 * Creates a signal that returns a Stable Proxy.
 * Updates to the signal (via set) will diff the new value against the old value
 * and trigger property-specific updates.
 */
export function createDiffingSignal<T extends object>(initialValue: T) {
  let currentValue = unwrap(initialValue)
  const signals = new Map<string | symbol, SignalAccessor<unknown>>()
  const presenceSignals = new Map<string | symbol, SignalAccessor<number>>()
  const presenceVersions = new Map<string | symbol, number>()
  const presenceSnapshots = new Map<string | symbol, boolean>()
  const descriptorSignals = new Map<string | symbol, SignalAccessor<number>>()
  const descriptorVersions = new Map<string | symbol, number>()
  const descriptorSnapshots = new Map<string | symbol, PropertyDescriptor | undefined>()
  type Method = (...args: unknown[]) => unknown
  const boundMethodCache = new WeakMap<object, Map<Method, Method>>()
  let prototypeSignal: SignalAccessor<number> | undefined
  let prototypeVersion = 0
  let prototypeSnapshot = Reflect.getPrototypeOf(currentValue as object)
  let iterateSignal: SignalAccessor<number> | undefined
  let iterateVersion = 0
  let ownKeysSnapshot = Reflect.ownKeys(currentValue as object)
  let ownDescriptorSnapshot = snapshotOwnDescriptors(currentValue as object)

  const hasSameOwnKeys = (aKeys: (string | symbol)[], bKeys: (string | symbol)[]): boolean => {
    if (aKeys.length !== bKeys.length) return false
    for (let i = 0; i < aKeys.length; i++) {
      if (aKeys[i] !== bKeys[i]) return false
    }
    return true
  }

  function snapshotOwnDescriptors(value: object): Map<string | symbol, PropertyDescriptor> {
    const snapshot = new Map<string | symbol, PropertyDescriptor>()
    for (const key of Reflect.ownKeys(value)) {
      const descriptor = Reflect.getOwnPropertyDescriptor(value, key)
      if (descriptor) snapshot.set(key, descriptor)
    }
    return snapshot
  }

  const ownDescriptorSnapshotChanged = (next: object, nextKeys: (string | symbol)[]): boolean => {
    for (const key of nextKeys) {
      if (
        descriptorShapeChanged(
          ownDescriptorSnapshot.get(key),
          Reflect.getOwnPropertyDescriptor(next, key),
        )
      ) {
        return true
      }
    }
    return false
  }

  const shouldBindMethod = (
    target: object,
    prop: string | symbol,
    value: unknown,
  ): value is Method => {
    if (typeof value !== 'function') return false
    if (Array.isArray(target) || isPlainObject(target)) return false

    let proto = Reflect.getPrototypeOf(target)
    while (proto) {
      const descriptor = Reflect.getOwnPropertyDescriptor(proto, prop)
      if (descriptor) return 'value' in descriptor && descriptor.value === value
      proto = Reflect.getPrototypeOf(proto)
    }
    return false
  }

  const bindMethod = (target: object, method: Method): Method => {
    let methods = boundMethodCache.get(target)
    if (!methods) {
      methods = new Map()
      boundMethodCache.set(target, methods)
    }

    let bound = methods.get(method)
    if (!bound) {
      bound = method.bind(target) as Method
      methods.set(method, bound)
    }
    return bound
  }

  const normalizeReadValue = (target: object, prop: string | symbol, value: unknown): unknown => {
    if (shouldBindMethod(target, prop, value)) {
      return bindMethod(target, value)
    }
    return value
  }

  const getPropSignal = (prop: string | symbol) => {
    let s = signals.get(prop)
    if (!s) {
      s = signal(Reflect.get(currentValue as object, prop), { equals: false })
      signals.set(prop, s)
    }
    return s
  }

  const trackPrototype = () => {
    if (!prototypeSignal) {
      prototypeSignal = signal(prototypeVersion)
    }
    prototypeSignal()
  }

  const bumpPrototype = () => {
    if (!prototypeSignal) return
    prototypeVersion += 1
    prototypeSignal(prototypeVersion)
  }

  const updatePrototype = (next: object): void => {
    const nextPrototype = Reflect.getPrototypeOf(next)
    const changed = prototypeSnapshot !== nextPrototype
    prototypeSnapshot = nextPrototype
    if (changed) {
      bumpPrototype()
    }
  }

  const bumpVersionedSignal = (
    versions: Map<string | symbol, number>,
    s: SignalAccessor<number>,
    prop: string | symbol,
  ) => {
    const nextVersion = (versions.get(prop) ?? 0) + 1
    versions.set(prop, nextVersion)
    s(nextVersion)
  }

  const getPresenceSignal = (prop: string | symbol) => {
    let s = presenceSignals.get(prop)
    if (!s) {
      s = signal(0)
      presenceSignals.set(prop, s)
      presenceVersions.set(prop, 0)
      presenceSnapshots.set(prop, Reflect.has(currentValue as object, prop))
    }
    return s
  }

  const getDescriptorSignal = (prop: string | symbol) => {
    let s = descriptorSignals.get(prop)
    if (!s) {
      s = signal(0)
      descriptorSignals.set(prop, s)
      descriptorVersions.set(prop, 0)
      descriptorSnapshots.set(prop, Reflect.getOwnPropertyDescriptor(currentValue as object, prop))
    }
    return s
  }

  const updatePresenceSignals = (next: object): void => {
    for (const [prop, s] of presenceSignals) {
      const oldHas = presenceSnapshots.get(prop)
      const newHas = Reflect.has(next, prop)
      presenceSnapshots.set(prop, newHas)
      if (oldHas !== newHas) {
        bumpVersionedSignal(presenceVersions, s, prop)
      }
    }
  }

  const updateDescriptorSignals = (next: object): void => {
    for (const [prop, s] of descriptorSignals) {
      const oldDescriptor = descriptorSnapshots.get(prop)
      const newDescriptor = Reflect.getOwnPropertyDescriptor(next, prop)
      descriptorSnapshots.set(prop, newDescriptor)
      if (descriptorContentChanged(oldDescriptor, newDescriptor)) {
        bumpVersionedSignal(descriptorVersions, s, prop)
      }
    }
  }

  const trackIterate = () => {
    if (!iterateSignal) {
      iterateSignal = signal(iterateVersion)
    }
    iterateSignal()
  }

  const bumpIterate = () => {
    if (!iterateSignal) return
    iterateVersion += 1
    iterateSignal(iterateVersion)
  }

  const updateIterateFromOwnKeys = (next: object): void => {
    const nextKeys = Reflect.ownKeys(next)
    const changed =
      !hasSameOwnKeys(ownKeysSnapshot, nextKeys) || ownDescriptorSnapshotChanged(next, nextKeys)
    ownKeysSnapshot = nextKeys
    ownDescriptorSnapshot = snapshotOwnDescriptors(next)
    if (changed) {
      bumpIterate()
    }
  }

  // The stable proxy we return
  const proxy = new Proxy({} as T, {
    get(_, prop) {
      if (prop === PROXY) return proxy
      if (prop === TARGET) return currentValue

      // Subscribe to property
      const s = getPropSignal(prop)
      return normalizeReadValue(currentValue as object, prop, s())
    },
    getPrototypeOf() {
      trackPrototype()
      return Reflect.getPrototypeOf(currentValue)
    },
    ownKeys() {
      trackIterate()
      return Reflect.ownKeys(currentValue)
    },
    has(target, prop) {
      getPresenceSignal(prop)()
      return Reflect.has(currentValue, prop)
    },
    getOwnPropertyDescriptor(target, prop) {
      getDescriptorSignal(prop)()
      const descriptor = Reflect.getOwnPropertyDescriptor(currentValue, prop)
      if (!descriptor) return undefined

      // Proxy target is a synthetic empty object. Returning a non-configurable
      // descriptor from the wrapped value can violate Proxy invariants.
      if (descriptor.configurable !== false) {
        return descriptor
      }

      if ('value' in descriptor) {
        return {
          configurable: true,
          enumerable: descriptor.enumerable ?? true,
          writable: descriptor.writable ?? true,
          value: descriptor.value,
        }
      }

      const normalized: PropertyDescriptor = {
        configurable: true,
        enumerable: descriptor.enumerable ?? true,
      }
      if (descriptor.get) normalized.get = descriptor.get
      if (descriptor.set) normalized.set = descriptor.set
      return normalized
    },
    set(_, prop) {
      throw new Error(
        `[Fict] Cannot set "${String(
          prop,
        )}" on a diffing signal proxy directly. Update the source value and call its writer instead.`,
      )
    },
  })

  const read = () => proxy

  const write = (newValue: T) => {
    const next = unwrap(newValue)
    const prev = currentValue
    currentValue = next

    if (prev === next) {
      // Same ref update: re-evaluate all tracked signals
      // This is necessary for in-place mutations
      for (const [prop, s] of signals) {
        const newVal = Reflect.get(next as object, prop)
        s(newVal)
      }
      updatePresenceSignals(next as object)
      updateDescriptorSignals(next as object)
      updatePrototype(next as object)
      updateIterateFromOwnKeys(next as object)
      return
    }

    // Diff logic
    // We only trigger signals for properties that exist in our cache (tracked)
    // and have changed.
    for (const [prop, s] of signals) {
      const oldHas = Reflect.has(prev as object, prop)
      const newHas = Reflect.has(next as object, prop)
      const oldDescriptor = Reflect.getOwnPropertyDescriptor(prev as object, prop)
      const newDescriptor = Reflect.getOwnPropertyDescriptor(next as object, prop)
      const oldOwn = oldDescriptor !== undefined
      const newOwn = newDescriptor !== undefined
      const oldVal = Reflect.get(prev as object, prop)
      const newVal = Reflect.get(next as object, prop)
      const receiverChanged =
        shouldBindMethod(prev as object, prop, oldVal) ||
        shouldBindMethod(next as object, prop, newVal)
      if (
        !Object.is(oldVal, newVal) ||
        oldHas !== newHas ||
        oldOwn !== newOwn ||
        descriptorShapeChanged(oldDescriptor, newDescriptor) ||
        receiverChanged
      ) {
        s(newVal)
      }
    }
    updatePresenceSignals(next as object)
    updateDescriptorSignals(next as object)
    updatePrototype(next as object)
    updateIterateFromOwnKeys(next as object)

    // Note: If new properties appeared that weren't tracked, we don't care
    // because no one is listening.
    // If we assume shape stability (Keyed List), this is efficient.
  }

  return [read, write] as const
}
