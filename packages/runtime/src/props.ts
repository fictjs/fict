import { isAsyncPending } from './async-state'
import {
  isPropGetter,
  isNonReactiveFn,
  isExplicitReactiveFn,
  propGetters,
  PROP_GETTER,
  nonReactive,
} from './function-markers'
import { createMemo } from './memo'
import { prepareChild } from './prepare-child'
import {
  isAsyncRejection,
  SIGNAL_MARKER,
  COMPUTED_MARKER,
  EFFECT_MARKER,
  EFFECT_SCOPE_MARKER,
  type ReactiveMarkers,
  registerAsyncRejection,
  untrack,
  withAsyncErrorScope,
} from './signal'

const rawToProxy = new WeakMap<object, object>()
const proxyToRaw = new WeakMap<object, object>()
// Snapshotting through the merge proxy traps would resolve a dynamic spread once
// per key. Retain its source layers so the snapshot materializer resolves each
// compiler-generated source getter only once.
export const mergedPropsSources = new WeakMap<object, readonly unknown[]>()

/**
 * @internal
 * Marks a prop getter so props proxy and runtime value paths can evaluate it.
 * Call expressions use an initialized memo: all consumers share one result until
 * its dependencies change, including object/function identity. Initial evaluation
 * preserves prop order and calls in unread props. An initially pending graph read
 * is retained for the eventual consumer; initialization errors still propagate.
 * Users normally never call this directly; the compiler injects it.
 */
export function __fictProp<T>(getter: () => T, initialize = false): () => T {
  if (initialize) {
    const read = getter
    getter = createMemo(() => prepareChild(read))
    const initialization = {}
    try {
      untrack(() => withAsyncErrorScope(initialization, getter))
    } catch (error) {
      if (isAsyncRejection(error, initialization)) {
        // Rejection values may themselves be pending tokens. Forward their
        // classification to the caller after restoring its tracking/error scope.
        registerAsyncRejection(error)
        throw error
      }
      if (!isAsyncPending(error)) throw error
    }
  }
  if (typeof getter === 'function' && getter.length === 0) {
    propGetters().add(getter)
    if (Object.isExtensible(getter)) {
      try {
        ;(getter as typeof getter & { [PROP_GETTER]?: boolean })[PROP_GETTER] = true
      } catch {
        // The registry still covers getters with non-writable properties.
      }
    }
  }
  return getter
}

function normalizePropsFunction(value: unknown): unknown {
  if (typeof value !== 'function') return value
  if (value.length !== 0) return value
  if (
    isPropGetter(value) ||
    (value as ReactiveMarkers)[SIGNAL_MARKER] === true ||
    (value as ReactiveMarkers)[COMPUTED_MARKER] === true ||
    isExplicitReactiveFn(value)
  ) {
    return value
  }
  if (
    (value as ReactiveMarkers)[EFFECT_MARKER] === true ||
    (value as ReactiveMarkers)[EFFECT_SCOPE_MARKER] === true ||
    isNonReactiveFn(value)
  )
    return value
  return nonReactive(value as (...args: unknown[]) => unknown)
}

function needsInvariantSafePropsTarget(props: Record<string, unknown>): boolean {
  for (const prop of Reflect.ownKeys(props)) {
    const descriptor = Object.getOwnPropertyDescriptor(props, prop)
    if (!descriptor || !('value' in descriptor)) continue
    if (!isPropGetter(descriptor.value)) continue
    if (!descriptor.configurable || !descriptor.writable) return true
  }
  return false
}

function createInvariantSafePropsTarget<T extends Record<string, unknown>>(props: T): T {
  const target = Object.create(Object.getPrototypeOf(props)) as T
  for (const prop of Reflect.ownKeys(props)) {
    const descriptor = Object.getOwnPropertyDescriptor(props, prop)
    if (!descriptor) continue
    if ('value' in descriptor && isPropGetter(descriptor.value)) {
      Object.defineProperty(target, prop, {
        ...descriptor,
        configurable: true,
        writable: true,
      })
      continue
    }
    Object.defineProperty(target, prop, descriptor)
  }
  return target
}

export function createPropsProxy<T extends Record<string, unknown>>(props: T): T {
  if (!props || typeof props !== 'object') {
    return props
  }

  if (proxyToRaw.has(props)) {
    return props
  }

  const cached = rawToProxy.get(props)
  if (cached) {
    return cached as T
  }

  const target = needsInvariantSafePropsTarget(props)
    ? createInvariantSafePropsTarget(props)
    : props

  return proxyProps(props, target)
}

// Traps receive the target and receiver on every call, so the handler
// never needs to capture an individual component's props.
const propsHandler: ProxyHandler<object> = {
  get(target, prop, receiver) {
    const value = Reflect.get(target, prop, receiver)
    if (typeof value !== 'function') return value
    if (isPropGetter(value)) {
      return value()
    }
    return normalizePropsFunction(value)
  },
  getOwnPropertyDescriptor(target, prop) {
    const descriptor = Object.getOwnPropertyDescriptor(target, prop)
    if (descriptor && 'value' in descriptor && isPropGetter(descriptor.value)) {
      return { ...descriptor, value: descriptor.value() }
    }
    return descriptor
  },
}

// Only the compiler passes a fresh, unshared object literal without
// invariant-constrained getters. Preserve the same proxy traps and identity.
export function proxyProps<T extends Record<string, unknown>>(props: T, target = props): T {
  const proxy = new Proxy<T>(target, propsHandler)

  rawToProxy.set(props, proxy)
  proxyToRaw.set(proxy, props)

  return proxy
}

export function unwrapProps<T extends Record<string, unknown>>(props: T): T {
  if (!props || typeof props !== 'object') {
    return props
  }
  return (proxyToRaw.get(props) as T | undefined) ?? props
}

/**
 * Merge multiple props-like objects while preserving lazy getters.
 * Later sources override earlier ones.
 *
 * Uses lazy lookup strategy - properties are only accessed when read,
 * avoiding upfront iteration of all keys.
 */
type MergeSource<T extends Record<string, unknown>> =
  | T
  | (() => unknown)
  | string
  | number
  | boolean
  | bigint
  | symbol

type EmptyProps = Record<never, never>
type PropValue<T> = T extends PropGetter<infer V> ? V : T

type MergeRecord<T> =
  T extends PropGetter<infer P>
    ? {
        [K in keyof NonNullable<P>]: PropValue<NonNullable<P>[K]>
      }
    : T extends object
      ? { [K in keyof T]: PropValue<T[K]> }
      : EmptyProps

type RequiredMergeKeys<T> = {
  [K in keyof T]-?: EmptyProps extends Pick<T, K> ? never : K
}[keyof T]

type MergeValue<A, B, K extends PropertyKey> = K extends keyof B
  ?
      | Exclude<B[K], undefined>
      | (undefined extends B[K] ? (K extends keyof A ? A[K] : undefined) : never)
  : K extends keyof A
    ? A[K]
    : never

type MergeRecords<A, B> = {
  [K in RequiredMergeKeys<A> | RequiredMergeKeys<B>]: MergeValue<A, B, K>
} & {
  [K in Exclude<keyof A | keyof B, RequiredMergeKeys<A> | RequiredMergeKeys<B>>]?: MergeValue<
    A,
    B,
    K
  >
}

/** Property types from each source, with later sources taking precedence. */
export type MergedProps<T extends readonly unknown[], Acc = EmptyProps> = T extends readonly [
  infer First,
  ...infer Rest,
]
  ? MergedProps<Rest, MergeRecords<Acc, MergeRecord<First>>>
  : number extends T['length']
    ? MergeRecords<Acc, Partial<MergeRecord<T[number]>>>
    : { [K in keyof Acc]: Acc[K] }

export function mergeProps<T extends readonly (object | null | undefined)[]>(
  ...sources: T
): MergedProps<T>
export function mergeProps<T extends Record<string, unknown>>(
  ...sources: (MergeSource<T> | null | undefined)[]
): Record<string, unknown>
export function mergeProps<T extends Record<string, unknown>>(
  ...sources: (MergeSource<T> | null | undefined)[]
): Record<string, unknown> {
  return mergePropsImpl(sources, true)
}

/** @internal JSX spreads use ordinary last-source-wins semantics, including undefined. */
export function mergePropsRaw<T extends Record<string, unknown>>(
  ...sources: (MergeSource<T> | null | undefined)[]
): Record<string, unknown> {
  return mergePropsImpl(sources, false)
}

function mergePropsImpl<T extends Record<string, unknown>>(
  sources: (MergeSource<T> | null | undefined)[],
  useDefaults: boolean,
): Record<string, unknown> {
  // Filter out null/undefined sources upfront and store as concrete type
  const validSources: MergeSource<T>[] = sources.filter((s): s is MergeSource<T> => s != null)

  if (validSources.length === 0) {
    return {}
  }

  const resolveSource = (src: MergeSource<T>): T | undefined => {
    // A lookup of any key evaluates the whole object, before its values are inserted.
    const value = isPropGetter(src) ? prepareChild(src) : src
    if (value == null) return undefined
    return unwrapProps(Object(value) as T)
  }

  const hasEnumerableOwnProp = (raw: T, prop: string | symbol): boolean => {
    const descriptor = Object.getOwnPropertyDescriptor(raw, prop)
    return descriptor?.enumerable === true
  }

  const hasProp = (prop: string | symbol) => {
    for (const src of validSources) {
      const raw = resolveSource(src)
      if (raw && hasEnumerableOwnProp(raw, prop)) {
        return true
      }
    }
    return false
  }

  const readProp = (prop: string | symbol) => {
    // Only return undefined if no source has this Symbol property
    // Search sources in reverse order (last wins)
    for (let i = validSources.length - 1; i >= 0; i--) {
      const src = validSources[i]!
      const raw = resolveSource(src)
      if (!raw || !hasEnumerableOwnProp(raw, prop)) continue

      const value = (raw as Record<string | symbol, unknown>)[prop]
      if (useDefaults) {
        const resolved = isPropGetter(value) ? value() : value
        if (resolved === undefined) continue
        return normalizePropsFunction(resolved)
      }
      // Preserve prop getters - let child component's createPropsProxy unwrap lazily
      // Note: For Symbol properties, we still wrap in getter if source is dynamic
      if (isPropGetter(src) && !isPropGetter(value)) {
        return __fictProp(() => {
          const latest = resolveSource(src)
          if (!latest || !hasEnumerableOwnProp(latest, prop)) return undefined
          return (latest as Record<string | symbol, unknown>)[prop]
        })
      }
      return value
    }
    return undefined
  }

  const readDescriptorValue = (prop: string | symbol) => {
    if (useDefaults) return readProp(prop)
    for (let i = validSources.length - 1; i >= 0; i--) {
      const src = validSources[i]!
      const raw = resolveSource(src)
      if (!raw || !hasEnumerableOwnProp(raw, prop)) continue
      return (raw as Record<string | symbol, unknown>)[prop]
    }
    return undefined
  }

  const merged = new Proxy({} as Record<string, unknown>, {
    get(_, prop) {
      return readProp(prop)
    },

    has(_, prop) {
      return hasProp(prop)
    },

    ownKeys() {
      const keys: Record<PropertyKey, true> = Object.create(null)
      for (const src of validSources) {
        const raw = resolveSource(src)
        if (raw) {
          for (const key of Reflect.ownKeys(raw)) {
            if (hasEnumerableOwnProp(raw, key)) {
              keys[key] = true
            }
          }
        }
      }
      return Reflect.ownKeys(keys)
    },

    getOwnPropertyDescriptor(_, prop) {
      if (!hasProp(prop)) return undefined
      return {
        enumerable: true,
        configurable: true,
        writable: true,
        value: readDescriptorValue(prop),
      }
    },
  })
  // Public merges have default fallback semantics and must be snapshotted as a
  // resolved layer. Only compiler spreads can be flattened into ordinary layers.
  if (useDefaults) proxyToRaw.set(merged, merged)
  else mergedPropsSources.set(merged, validSources)
  return merged
}

export type PropGetter<T> = (() => T) & { __fictProp: true }

export interface PropOptions {
  unwrap?: boolean
}

/**
 * Create a keyed prop getter that tracks both the key and the target access.
 * Useful for dynamic property access like obj[key] where key is reactive.
 */
export function keyed<T, K extends string | number | symbol>(
  target: T | PropGetter<T>,
  key: K | (() => K),
  options?: PropOptions,
): PropGetter<unknown> {
  return prop(() => {
    const resolvedTarget = isPropGetter(target) ? (target as () => T)() : target
    const resolvedKey = typeof key === 'function' ? (key as () => K)() : key
    return (resolvedTarget as Record<string | number | symbol, unknown>)[resolvedKey]
  }, options)
}
/**
 * Memoize a prop getter to cache expensive computations.
 * Use when prop expressions involve heavy calculations or you need lazy, reactive props.
 * Set { unwrap: false } to keep nested prop getters as values.
 *
 * @example
 * ```tsx
 * // Explicitly construct a lazy cached value for manually assembled props.
 * // Compiled JSX call props already share a cached result between consumers.
 * const memoizedData = prop(() => expensiveComputation(list, filter))
 * <Child data={memoizedData} />
 * ```
 */
export function prop<T>(getter: () => T, options?: PropOptions): PropGetter<T> {
  if (isPropGetter(getter)) {
    return getter as PropGetter<T>
  }
  // Capture getter to avoid type narrowing from isPropGetter guard
  const fn: () => T = getter
  const unwrap = options?.unwrap !== false
  // Wrap in prop so component props proxy auto-unwraps when passed down.
  return __fictProp(
    createMemo(() => {
      const value = prepareChild(fn)
      if (unwrap && isPropGetter(value)) {
        return (value as () => T)()
      }
      return value
    }),
  ) as PropGetter<T>
}
