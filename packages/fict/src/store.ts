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
import { createSignal, type Signal } from '@fictjs/runtime/advanced'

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

/** Dev mode detection */
const isDev =
  typeof __DEV__ !== 'undefined'
    ? __DEV__
    : typeof process === 'undefined' || process.env?.NODE_ENV !== 'production'

/** Track if we've warned about direct mutation for a target object */
const MUTATION_WARNED = new WeakSet<object>()

/** Properties to skip for direct mutation warning (built-in/internal properties) */
const SKIP_MUTATION_WARNING_PROPS: (string | symbol)[] = [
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

// Every signal bucket has a null prototype, so even "constructor" and
// "__proto__" can be looked up directly without inherited cache entries.
type SignalBucket = Record<string | symbol, Signal<unknown>>
type PresenceSignalBucket = Record<string | symbol, Signal<boolean>>
interface DescriptorSignalEntry {
  signal: Signal<number>
  version: number
}

type DescriptorSignalBucket = Record<string | symbol, DescriptorSignalEntry>

/** Cache of signals per object property */
const SIGNAL_CACHE = new WeakMap<object, SignalBucket>()

/** Cache of property-presence signals used by the `in` operator. */
const PRESENCE_SIGNAL_CACHE = new WeakMap<object, PresenceSignalBucket>()

/** Cache of descriptor-version signals used by reflection APIs. */
const DESCRIPTOR_SIGNAL_CACHE = new WeakMap<object, DescriptorSignalBucket>()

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

const BOUND_METHOD_CACHE = new WeakMap<object, Map<string | symbol, BoundMethodEntry>>()

function clearBoundMethod(target: object, prop: string | symbol, keep?: unknown): void {
  const methods = BOUND_METHOD_CACHE.get(target)
  if (methods?.get(prop)?.ref === keep) return
  if (methods?.delete(prop) && !methods.size) BOUND_METHOD_CACHE.delete(target)
}

/** Special key for tracking iteration (Object.keys, for-in, etc.) */
const ITERATE_KEY = Symbol('iterate')

/** Tokens used to invalidate a value signal without evaluating or wrapping it. */
const VALUE_INVALIDATIONS = new WeakSet<object>()

function createValueInvalidation(): object {
  const token = {}
  VALUE_INVALIDATIONS.add(token)
  return token
}

function isValueInvalidation(value: unknown): boolean {
  return typeof value === 'object' && value !== null && VALUE_INVALIDATIONS.has(value)
}

/**
 * Get or create a signal for a specific property on a target object.
 * @internal
 */
function getSignal(target: object, prop: string | symbol, initialValue: unknown): Signal<unknown> {
  let signals = SIGNAL_CACHE.get(target)
  if (!signals) {
    signals = Object.create(null) as SignalBucket
    SIGNAL_CACHE.set(target, signals)
  }
  // Getter results can change through other dependencies without a write
  // to this key. Replacing the getter must invalidate even its first result.
  return (signals[prop] ??= createSignal(
    prop !== ITERATE_KEY && getPropertyDescriptor(target, prop)?.get
      ? createValueInvalidation()
      : initialValue,
    { equals: Object.is },
  ))
}

// A store prototype already tracks its own keys. Track shadowing separately
// so deleting an equal-valued override can subscribe to the prototype again.
function trackedPresence(target: object, prop: string | symbol): boolean {
  return (target as IndexableObject)[STORE_PROXY]
    ? Object.prototype.hasOwnProperty.call(target, prop)
    : Reflect.has(target, prop)
}

/**
 * Get or create a signal that tracks whether a property exists on a target.
 * Presence must be tracked separately from value so an own `undefined` key can
 * be distinguished from a missing key.
 * @internal
 */
function getPresenceSignal(target: object, prop: string | symbol): Signal<boolean> {
  let signals = PRESENCE_SIGNAL_CACHE.get(target)
  if (!signals) {
    signals = Object.create(null) as PresenceSignalBucket
    PRESENCE_SIGNAL_CACHE.set(target, signals)
  }
  return (signals[prop] ??= createSignal(trackedPresence(target, prop)))
}

/** Notify `in` subscribers when a property's presence changes. */
function triggerPresence(target: object, prop: string | symbol): void {
  PRESENCE_SIGNAL_CACHE.get(target)?.[prop]?.(trackedPresence(target, prop))
}

/** Get or create a version signal for an own-property descriptor. */
function getDescriptorSignal(target: object, prop: string | symbol): Signal<number> {
  let signals = DESCRIPTOR_SIGNAL_CACHE.get(target)
  if (!signals) {
    signals = Object.create(null) as DescriptorSignalBucket
    DESCRIPTOR_SIGNAL_CACHE.set(target, signals)
  }
  return (signals[prop] ??= { signal: createSignal(0), version: 0 }).signal
}

/** Notify descriptor consumers without reading the property's value. */
function triggerDescriptor(target: object, prop: string | symbol): void {
  const entry = DESCRIPTOR_SIGNAL_CACHE.get(target)?.[prop]
  if (!entry) return
  entry.version += 1
  entry.signal(entry.version)
}

/**
 * Trigger iteration signal to notify consumers that keys have changed.
 * @internal
 */
function triggerIteration(target: object): void {
  const signals = SIGNAL_CACHE.get(target)
  const signal = signals?.[ITERATE_KEY]
  if (signal) {
    const current = untrack(() => signal()) as number
    signal(current + 1)
  }
}

// Deleting an own property may expose inherited data or an accessor. Keep
// getters lazy and let the next tracked read run them with the proxy receiver.
function publishVisibleValue(
  target: object,
  prop: string | symbol,
  own?: PropertyDescriptor,
): void {
  const signal = SIGNAL_CACHE.get(target)?.[prop]
  const descriptor = own ?? (signal && getPropertyDescriptor(target, prop))
  const value = descriptor?.value
  const exact = mustReturnExactDataValue(descriptor)
  clearBoundMethod(target, prop, !exact && value)
  if (signal) {
    // A frozen data property exposes the exact value, even if the raw
    // reference behind a previously proxied object or bound method is unchanged.
    const unwrap = exact && (typeof value === 'function' || PROXY_CACHE.has(value))
    signal((descriptor && !('value' in descriptor)) || unwrap ? createValueInvalidation() : value)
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
  const signals = SIGNAL_CACHE.get(target)
  signals?.['length']?.(length)
  if (length < previous) {
    // Keep small removals (e.g. pop) proportional to the suffix. For a large
    // sparse truncation, visit tracked keys instead of billions of holes.
    if (previous - length <= 64) {
      for (let i = length; i < previous; i++) notifyRemovedProperty(target, String(i))
    } else {
      const tracked = {
        ...signals,
        ...PRESENCE_SIGNAL_CACHE.get(target),
        ...DESCRIPTOR_SIGNAL_CACHE.get(target),
      }
      for (const key of Object.keys(tracked)) {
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
  const own = Reflect.getOwnPropertyDescriptor(target, prop)
  if (own) return own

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
    SIGNAL_CACHE.get(target)?.['length']?.(target.length)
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

/**
 * Create a deep reactive store using Proxy.
 *
 * Unlike `$state` (which is shallow and compiler-transformed), `$store` provides:
 * - **Deep reactivity**: Nested objects are automatically wrapped in proxies
 * - **Direct mutation**: Modify properties directly without spread operators
 * - **Path-level tracking**: Only components reading changed paths re-render
 *
 * @param initialValue - The initial object to make reactive
 * @returns A reactive proxy of the object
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

  const proxy = new Proxy(initialValue, {
    get(target, prop, receiver) {
      // A record inheriting from a store still needs its own proxy.
      if (prop === STORE_PROXY) return proxy
      if (proxyOwner) getPresenceSignal(target, prop)()

      let currentValue: unknown
      try {
        currentValue = Reflect.get(target, prop, receiver ?? proxy)
      } catch (error) {
        // A consumer that catches a getter error must be able to retry, even
        // if the first successful value is undefined.
        getSignal(target, prop, createValueInvalidation())()
        throw error
      }
      // Always touch the signal so reference changes to this property are tracked,
      // even if the value is an object we proxy further.
      const signal = getSignal(target, prop, currentValue)
      const trackedValue = signal()

      // Remove "read-time write" - direct mutation is now undefined behavior
      // In dev mode, warn once per object if we detect the underlying object was mutated directly
      if (
        isDev &&
        !Object.is(currentValue, trackedValue) &&
        !isValueInvalidation(trackedValue) &&
        (!proxyOwner || Object.prototype.hasOwnProperty.call(target, prop)) &&
        !getPropertyDescriptor(target, prop)?.get &&
        !SKIP_MUTATION_WARNING_PROPS.includes(prop) &&
        !MUTATION_WARNED.has(target)
      ) {
        MUTATION_WARNED.add(target)
        console.warn(`[fict] Use $store for ${String(prop)}.`)
      }

      if (typeof currentValue === 'function') {
        // Prototype lookup reaches this trap with the child as receiver.
        // Only the receiving store can bind and cache the method.
        if (
          receiver !== proxy ||
          mustReturnExactDataValue(Reflect.getOwnPropertyDescriptor(target, prop))
        ) {
          return currentValue
        }

        let boundMethods = BOUND_METHOD_CACHE.get(target)
        if (!boundMethods) {
          boundMethods = new Map()
          BOUND_METHOD_CACHE.set(target, boundMethods)
        }
        const cached = boundMethods.get(prop)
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
        boundMethods.set(prop, { ref: currentValue as AnyFn, bound })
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

      // For primitives (and functions), we return the signal value (which tracks the read)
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
      getSignal(target, ITERATE_KEY, 0)()
      return Reflect.ownKeys(target)
    },

    has(target, prop) {
      getPresenceSignal(target, prop)()
      return Reflect.has(target, prop)
    },

    getOwnPropertyDescriptor(target, prop) {
      getDescriptorSignal(target, prop)()
      getSignal(target, ITERATE_KEY, 0)()
      return Reflect.getOwnPropertyDescriptor(target, prop)
    },

    defineProperty(target, prop, descriptor) {
      const oldLength = Array.isArray(target) ? target.length : undefined
      const oldDescriptor = Reflect.getOwnPropertyDescriptor(target, prop)
      const result = Reflect.defineProperty(target, prop, descriptor)

      notifyWrite(target, prop, oldDescriptor, oldLength, result)

      return result
    },
  })

  PROXY_CACHE.set(initialValue, proxy)
  return proxy
}
