/**
 * @fileoverview Deep reactive store implementation for Fict.
 *
 * `$store` creates a deeply reactive proxy that tracks property access at the path level.
 * It is the only user-facing deep store API. Runtime `createStore` remains an
 * internal compiler/resume helper; application code should import `$store`.
 *
 * @example
 * ```typescript
 * const user = $store({ name: 'Alice', address: { city: 'London' } })
 * user.address.city = 'Paris' // Fine-grained reactive update
 * ```
 */

import { batch, untrack } from '@fictjs/runtime'
import { __fictCreateStoreTracker } from '@fictjs/runtime/advanced'

/** Function type for bound methods */
type AnyFn = (...args: unknown[]) => unknown

/** Cache entry for bound methods to preserve identity */
interface BoundMethodEntry {
  ref: AnyFn
  bound: AnyFn
}

/** Type for objects with indexable properties */
type IndexableObject = Record<string | symbol, unknown>

/** Symbol to mark proxies and prevent double-wrapping */
const STORE_PROXY = Symbol('fict-store-proxy')

/** Cache of proxied objects to avoid duplicate proxies */
const PROXY_CACHE = new WeakMap<object, unknown>()

// Keep the samples, warning filter and checks behind one build-time branch.
// In unbundled browsers the store still defaults to development diagnostics.
const diagnostics = (
  typeof __DEV__ !== 'undefined'
    ? __DEV__
    : typeof process === 'undefined' || process.env?.NODE_ENV !== 'production'
)
  ? /* @__PURE__ */ createMutationDiagnostics()
  : undefined

function createMutationDiagnostics() {
  const warned = new WeakSet<object>()

  const ignored: (string | symbol)[] = [
    'constructor',
    'prototype',
    '__proto__',
    'toString',
    'valueOf',
    'toLocaleString',
    'hasOwnProperty',
    'isPrototypeOf',
    'propertyIsEnumerable',
    Symbol.toStringTag,
    Symbol.iterator,
    Symbol.toPrimitive,
  ]

  // Dev-only mutation detection must work even for imperative reads, without
  // creating a subscriber or registering global DevTools setters.
  const samples = new WeakMap<object, Map<string | symbol, unknown>>()

  function checkRawMutation(target: object, prop: string | symbol, value: unknown): void {
    if (warned.has(target) || ignored.includes(prop)) return
    let values = samples.get(target)
    if (!values) {
      values = new Map()
      samples.set(target, values)
    }
    if (!values.has(prop)) {
      if (!getPropertyDescriptor(target, prop)?.get) values.set(prop, value)
    } else if (!Object.is(values.get(prop), value) && !getPropertyDescriptor(target, prop)?.get) {
      warned.add(target)
      samples.delete(target)
      console.warn(`[fict] Use $store for ${String(prop)}.`)
    }
  }

  function updateSample(
    target: object,
    prop: string | symbol,
    descriptor?: PropertyDescriptor,
  ): void {
    const values = samples.get(target)
    if (!values?.has(prop)) return
    if (descriptor && 'value' in descriptor) values.set(prop, descriptor.value)
    else values.delete(prop)
  }

  return {
    checkRawMutation,
    updateSample,
    sampledKeys: (target: object) => samples.get(target)?.keys(),
  }
}

/** Cache of bound methods to preserve function identity across reads */
const ARRAY_MUTATORS = new Set([
  'push',
  'pop',
  'shift',
  'unshift',
  'splice',
  'sort',
  'reverse',
  'fill',
  'copyWithin',
])

// Most records only bind one method. Store that entry directly and
// promote it to a table when another key needs a stable binding.
type MethodKey = string | symbol
type MethodCache = (BoundMethodEntry & { key: MethodKey }) | Map<MethodKey, BoundMethodEntry>
const BOUND_METHOD_CACHE = new WeakMap<object, MethodCache>()

function boundMethod(methods: MethodCache | undefined, key: MethodKey) {
  return methods instanceof Map ? methods.get(key) : methods?.key === key ? methods : undefined
}

function clearBoundMethod(target: object, key: MethodKey, keep?: unknown): void {
  const methods = BOUND_METHOD_CACHE.get(target)
  if (!methods) return
  const cached = boundMethod(methods, key)
  if (!cached || cached.ref === keep) return
  if (methods instanceof Map) {
    methods.delete(key)
    if (methods.size) return
  }
  BOUND_METHOD_CACHE.delete(target)
}

function cacheBoundMethod(
  target: object,
  methods: MethodCache | undefined,
  key: MethodKey,
  ref: AnyFn,
  bound: AnyFn,
) {
  if (methods instanceof Map) {
    methods.set(key, { ref, bound })
  } else if (!methods || methods.key === key) {
    BOUND_METHOD_CACHE.set(target, { key, ref, bound })
  } else {
    const table = new Map<MethodKey, BoundMethodEntry>()
    table.set(methods.key, { ref: methods.ref, bound: methods.bound })
    table.set(key, { ref, bound })
    BOUND_METHOD_CACHE.set(target, table)
  }
}

/** Special key for tracking iteration (Object.keys, for-in, etc.) */
const ITERATE_KEY = Symbol('iterate')

// Accessors can depend on other keys. An opaque token invalidates a getter
// when it becomes a data property, even when the values happen to match.
const values = /* @__PURE__ */ __fictCreateStoreTracker<unknown>((target, key, value) =>
  key !== ITERATE_KEY && getPropertyDescriptor(target, key)?.get ? {} : value,
)
const presence = /* @__PURE__ */ __fictCreateStoreTracker<boolean>(trackedPresence)
const descriptors = /* @__PURE__ */ __fictCreateStoreTracker<number>()

// A store prototype already tracks its own keys. Track shadowing separately
// so deleting an equal-valued override can subscribe to the prototype again.
function trackedPresence(target: object, prop: string | symbol): boolean {
  return (target as IndexableObject)[STORE_PROXY]
    ? Object.prototype.hasOwnProperty.call(target, prop)
    : Reflect.has(target, prop)
}

function triggerPresence(target: object, prop: string | symbol): void {
  presence.get(target, prop)?.signal(trackedPresence(target, prop))
}

function triggerDescriptor(target: object, prop: string | symbol): void {
  const entry = descriptors.get(target, prop)
  if (entry) entry.signal(entry.pendingValue + 1)
}

function triggerIteration(target: object): void {
  const entry = values.get(target, ITERATE_KEY)
  if (entry) entry.signal((entry.pendingValue as number) + 1)
}

// Deleting an own property may expose inherited data or an accessor. Keep
// getters lazy and let the next tracked read run them with the proxy receiver.
function publishVisibleValue(
  target: object,
  prop: string | symbol,
  own?: PropertyDescriptor,
): void {
  const entry = values.get(target, prop)
  if (diagnostics) diagnostics.updateSample(target, prop, own)
  const descriptor = own ?? (entry && getPropertyDescriptor(target, prop))
  const value = descriptor?.value
  const exact = mustReturnExactDataValue(descriptor)
  clearBoundMethod(target, prop, !exact && value)
  if (entry) {
    // A frozen data property exposes the exact value, even if the raw
    // reference behind a previously proxied object or bound method is unchanged.
    const unwrap = exact && (typeof value === 'function' || PROXY_CACHE.has(value))
    entry.signal((descriptor && !('value' in descriptor)) || unwrap ? {} : value)
  }
  triggerPresence(target, prop)
}

function notifyRemovedProperty(target: object, prop: string | symbol): void {
  publishVisibleValue(target, prop)
  triggerDescriptor(target, prop)
}

// ArraySetLength may delete a suffix or freeze length before returning false.
// Reconcile the actual descriptor once, including writes via Reflect.set.
function notifyArrayLength(target: unknown[], before: PropertyDescriptor | undefined): void {
  const after = Reflect.getOwnPropertyDescriptor(target, 'length')
  if (!before || !descriptorContentChanged(before, after)) return
  triggerDescriptor(target, 'length')
  const length = target.length
  const previous = before.value as number
  if (length === previous) return
  values.get(target, 'length')?.signal(length)
  if (diagnostics) diagnostics.updateSample(target, 'length', after)
  if (length < previous) {
    // Keep small removals (e.g. pop) proportional to the suffix. For a large
    // sparse truncation, visit tracked keys instead of billions of holes.
    if (previous - length <= 64) {
      for (let i = length; i < previous; i++) notifyRemovedProperty(target, String(i))
    } else {
      const tracked = new Set(values.keys(target))
      for (const key of presence.keys(target)) tracked.add(key)
      for (const key of descriptors.keys(target)) tracked.add(key)
      // Untracked method reads still bind and cache the array as receiver.
      const methods = BOUND_METHOD_CACHE.get(target)
      if (methods instanceof Map) {
        for (const key of methods.keys()) tracked.add(key)
      } else if (methods) tracked.add(methods.key)
      if (diagnostics) {
        for (const key of diagnostics.sampledKeys(target) ?? []) tracked.add(key)
      }
      for (const key of tracked) {
        if (typeof key !== 'string') continue
        const index = Number(key)
        if (Number.isInteger(index) && String(index) === key && index >= length && index < previous)
          notifyRemovedProperty(target, key)
      }
    }
    triggerIteration(target)
  }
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

function notifyWrite(
  target: object,
  prop: string | symbol,
  before: PropertyDescriptor | undefined,
  oldLength: number | undefined,
  result: boolean,
): void {
  if (prop === 'length' && Array.isArray(target)) {
    notifyArrayLength(target, before)
    return
  }
  if (!result) return

  const after = Reflect.getOwnPropertyDescriptor(target, prop)
  if (!descriptorContentChanged(before, after)) return
  publishVisibleValue(target, prop, after)
  triggerDescriptor(target, prop)
  if (descriptorShapeChanged(before, after)) triggerIteration(target)

  if (Array.isArray(target) && target.length !== oldLength) {
    values.get(target, 'length')?.signal(target.length)
    if (diagnostics) diagnostics.updateSample(target, 'length', { value: target.length })
    triggerDescriptor(target, 'length')
  }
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

/**
 * Only arrays and plain records support transparent deep proxying. Branded
 * platform objects and class instances rely on their original receiver for
 * internal slots/private fields and are therefore treated as opaque values.
 */
function isWrappableStoreObject(value: object): boolean {
  if (Array.isArray(value)) return true
  const prototype = Object.getPrototypeOf(value)
  if (prototype === null || prototype === Object.prototype) return true

  const constructor = Object.getOwnPropertyDescriptor(prototype, 'constructor')
  return !constructor || constructor.value === Object
}

// Only records inheriting a store need extra presence tracking. Share the
// traps for each case instead of closing over every raw record and proxy.
// A proxy is in the cache before any of its traps can be observed.
interface StoreHandler extends ProxyHandler<object> {
  readonly inherited: boolean
}
const storeHandler: StoreHandler = {
  inherited: false,
  get(target, prop, receiver) {
    // A record inheriting from a store still needs its own proxy.
    if (prop === STORE_PROXY) return PROXY_CACHE.get(target)
    if (this.inherited) presence.track(target, prop, false)

    let currentValue: unknown
    try {
      currentValue = Reflect.get(target, prop, receiver ?? PROXY_CACHE.get(target))
    } catch (error) {
      // A consumer that catches a getter error must be able to retry, even
      // if the first successful value is undefined.
      values.track(target, prop, {})
      throw error
    }
    values.track(target, prop, currentValue)
    if (diagnostics && (!this.inherited || Object.prototype.hasOwnProperty.call(target, prop))) {
      diagnostics.checkRawMutation(target, prop, currentValue)
    }

    if (typeof currentValue === 'function') {
      const proxy = PROXY_CACHE.get(target)
      // Prototype lookup reaches this trap with the child as receiver.
      // Only the receiving store can bind and cache the method.
      if (
        receiver !== proxy ||
        mustReturnExactDataValue(Reflect.getOwnPropertyDescriptor(target, prop))
      ) {
        return currentValue
      }

      const cached = boundMethod(BOUND_METHOD_CACHE.get(target), prop)
      if (cached && cached.ref === currentValue) {
        return cached.bound
      }

      const bound =
        Array.isArray(target) &&
        ARRAY_MUTATORS.has(String(prop)) &&
        currentValue === Reflect.get(Array.prototype, prop)
          ? (...args: unknown[]) =>
              untrack(() => batch(() => Reflect.apply(currentValue, proxy, args)))
          : (currentValue as AnyFn).bind(proxy)

      // Function.bind reads length and name. Their getters can read or
      // replace this method and hand out another binding in the meantime.
      const methods = BOUND_METHOD_CACHE.get(target)
      const current = boundMethod(methods, prop)
      if (current?.ref !== cached?.ref || current?.bound !== cached?.bound) {
        return current?.ref === currentValue ? current.bound : bound
      }
      cacheBoundMethod(target, methods, prop, currentValue as AnyFn, bound)
      return bound
    }
    clearBoundMethod(target, prop)

    // If the value is an object/array, we recursively wrap it in a store
    if (typeof currentValue === 'object' && currentValue !== null) {
      if (mustReturnExactDataValue(Reflect.getOwnPropertyDescriptor(target, prop))) {
        return currentValue
      }

      return $store(currentValue as Record<string, unknown>)
    }

    return currentValue
  },

  set(target, prop, value, receiver) {
    // Ordinary writes notify through the receiver's defineProperty trap,
    // even when a setter replaces itself and then throws. Only a completed
    // setter may require an extra invalidation for hidden state.
    const setter = getPropertyDescriptor(target, prop)?.set
    const result = untrack(() => Reflect.set(target, prop, value, receiver))
    if (setter && result) publishVisibleValue(target, prop)
    return result
  },

  deleteProperty(target, prop) {
    const hadKey = Object.prototype.hasOwnProperty.call(target, prop)
    const result = Reflect.deleteProperty(target, prop)

    if (result && hadKey) {
      notifyRemovedProperty(target, prop)
      triggerIteration(target)
    }

    return result
  },

  ownKeys(target) {
    values.track(target, ITERATE_KEY, 0)
    return Reflect.ownKeys(target)
  },

  has(target, prop) {
    presence.track(target, prop, false)
    return Reflect.has(target, prop)
  },

  getOwnPropertyDescriptor(target, prop) {
    descriptors.track(target, prop, 0)
    values.track(target, ITERATE_KEY, 0)
    return Reflect.getOwnPropertyDescriptor(target, prop)
  },

  defineProperty(target, prop, descriptor) {
    const oldLength = Array.isArray(target) ? target.length : undefined
    const oldDescriptor = Reflect.getOwnPropertyDescriptor(target, prop)
    const result = Reflect.defineProperty(target, prop, descriptor)

    notifyWrite(target, prop, oldDescriptor, oldLength, result)

    return result
  },
}

const inheritedStoreHandler: StoreHandler = { ...storeHandler, inherited: true }

/**
 * Create a deep reactive store using Proxy.
 *
 * Reads through the proxy subscribe to individual properties. Mutate nested
 * plain records and arrays through that proxy to notify subscribers.
 *
 * Maps, sets, dates and class instances keep their original identity. Editing
 * them in place does not notify the store. Assign a new instance to the
 * containing property when a change should update consumers.
 *
 * @param initialValue - The initial object to make reactive
 * @returns A cached proxy for a wrappable object, or the original opaque value
 *
 * @example
 * ```tsx
 * import { $store } from 'fict'
 *
 * const form = $store({
 *   user: { name: '', email: '' },
 *   settings: { theme: 'light' }
 * })
 *
 * // Direct mutation works
 * form.user.name = 'Alice'
 *
 * // In JSX - only updates when form.user.name changes
 * <input value={form.user.name} />
 * ```
 *
 * @public
 */
export function $store<T extends object>(initialValue: T): T {
  if (typeof initialValue !== 'object' || initialValue === null) {
    return initialValue
  }

  const proxyOwner = (initialValue as IndexableObject)[STORE_PROXY]
  if (proxyOwner === initialValue) return initialValue

  if (!isWrappableStoreObject(initialValue)) {
    return initialValue
  }

  const cachedProxy = PROXY_CACHE.get(initialValue)
  if (cachedProxy) return cachedProxy as T

  const proxy = new Proxy<T>(initialValue, proxyOwner ? inheritedStoreHandler : storeHandler)
  PROXY_CACHE.set(initialValue, proxy)
  return proxy
}
