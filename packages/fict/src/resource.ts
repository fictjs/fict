/**
 * @fileoverview Async data fetching with caching and Suspense support.
 *
 * The `resource` function creates a reactive data fetcher that:
 * - Cancels no-cache requests when their last owner leaves
 * - Supports Suspense for loading states
 * - Provides caching with TTL and stale-while-revalidate
 * - Handles errors gracefully
 */

import { createEffect, onCleanup, untrack } from '@fictjs/runtime'
import { createSignal, isReactive, reactive } from '@fictjs/runtime/advanced'
import {
  __fictGetCurrentSSRSession,
  __fictIsSSRSessionActive,
  __fictCreateAsyncSource,
  __fictIsAsyncConsumer,
  __fictOwnSuspenseToken,
  type AsyncSource,
} from '@fictjs/runtime/internal'

const isDev =
  typeof __DEV__ !== 'undefined'
    ? __DEV__
    : typeof process === 'undefined' || process.env?.NODE_ENV !== 'production'

/**
 * The result of reading a resource.
 *
 * @typeParam T - The type of data returned by the fetcher
 */
export interface ResourceResult<T> {
  /** The fetched data, or undefined if not yet loaded or on error */
  readonly data: T | undefined
  /** Whether the resource is currently loading (initial fetch or refetch) */
  readonly loading: boolean
  /**
   * Any error that occurred during fetching.
   * Type is unknown since errors can be any value in JavaScript.
   */
  readonly error: unknown
  /** Manually trigger a refetch of the resource */
  refresh: () => void
}

/**
 * Cache configuration options for a resource.
 */
export interface ResourceCacheOptions {
  /**
   * Caching mode:
   * - `'memory'`: Cache responses in memory (default)
   * - `'none'`: No persistent cache; active readers and Suspense retries share work
   * @default 'memory'
   */
  mode?: 'memory' | 'none'

  /**
   * Memory-cache scope during server-side rendering:
   * - `'request'`: Isolate entries to the active SSR request (default)
   * - `'shared'`: Share entries across SSR requests for explicitly public data
   *
   * In the browser, memory caching remains scoped to the resource instance.
   * @default 'request'
   */
  scope?: 'request' | 'shared'

  /**
   * Time-to-live in milliseconds before cached data is considered stale.
   * @default Infinity
   */
  ttlMs?: number

  /**
   * If true, return stale cached data immediately while refetching in background.
   * @default false
   */
  staleWhileRevalidate?: boolean

  /**
   * If true, cache error responses as well.
   * @default false
   */
  cacheErrors?: boolean

  /**
   * Maximum number of cached entries. Least-recently-used entries beyond
   * this bound are evicted (in-flight entries are never evicted).
   * @default 256
   */
  maxEntries?: number
}

/**
 * Configuration options for creating a resource.
 *
 * @typeParam T - The type of data returned by the fetcher
 * @typeParam Args - The type of arguments passed to the fetcher
 */
export interface ResourceOptions<T, Args> {
  /**
   * Custom cache key. Can be a static value or a function that computes
   * the key from the args. If not provided, args are used as the key.
   */
  // Spell out unknown so TypeScript retains the callback's contextual type
  // while still accepting opaque static keys, including null and undefined.
  key?: ((args: Args) => unknown) | NonNullable<unknown> | null | undefined

  /**
   * The fetcher function that performs the async data retrieval.
   * Receives an AbortController signal for cancellation support.
   */
  fetch: (ctx: { signal: AbortSignal }, args: Args) => Promise<T>

  /**
   * If true, the resource will throw a Suspense token while loading,
   * enabling React-like Suspense boundaries.
   * @default false
   */
  suspense?: boolean

  /**
   * Cache configuration options.
   */
  cache?: ResourceCacheOptions

  /**
   * A value or explicitly marked reactive getter that, when changed, resets the resource.
   * Useful for clearing cache when certain conditions change.
   */
  reset?: unknown | (() => unknown)
}

/**
 * Return type of the resource factory.
 *
 * @typeParam T - The type of data returned by the fetcher
 * @typeParam Args - The type of arguments passed to the fetcher
 */
export interface Resource<T, Args> {
  /**
   * Read the resource data, triggering a fetch if needed.
   * Can accept static args or an explicitly marked reactive getter.
   *
   * Only a getter wrapped with `reactive(() => args)`, a signal or a memo is
   * called. Any other function is passed to the fetcher as the arguments
   * value, and development builds warn about it.
   *
   * @param argsAccessor - Arguments or an explicitly marked getter returning arguments
   */
  read(argsAccessor: (() => Args) | Args): ResourceResult<T>

  /**
   * Invalidate cached data, causing the next read to refetch.
   *
   * @param key - Invalidate one key, including explicit undefined. Omit to invalidate all.
   */
  invalidate(key?: unknown): void

  /**
   * Prefetch data without reading it. Useful for eager loading.
   *
   * @param args - Arguments to pass to the fetcher
   * @param keyOverride - Optional cache key override
   */
  prefetch(args: Args, keyOverride?: unknown): void

  /**
   * Optimistically update cached data for a given args/key.
   *
   * @param argsAccessor - Arguments or an explicitly marked getter returning arguments
   * @param value - New value or updater function
   * @param options - Optional settings (key override, revalidate)
   */
  mutate(
    argsAccessor: (() => Args) | Args,
    value: T | ((prev: T | undefined) => T),
    options?: { key?: unknown; revalidate?: boolean },
  ): void
}

/**
 * Resource status values for tracking fetch lifecycle.
 * @internal
 */
export type ResourceStatus = 'idle' | 'pending' | 'success' | 'error'

/**
 * Internal cache entry for a resource.
 * Tracks the reactive state and metadata for a single cached fetch.
 *
 * @typeParam T - The type of data returned by the fetcher
 * @typeParam Args - The type of arguments passed to the fetcher
 * @internal
 */
interface ResourceEntry<T> {
  /** Async graph state; cache policy owns its transport and lifetime. */
  source: AsyncSource<T>
  /** No-cache work is owned by readers, prefetches and suspended replay. */
  retain?: () => () => void
  /** Suspended setup retries retain resolved values until the boundary commits. */
  replayOwners: number
  dataProjection?: () => T | undefined
  loadingProjection?: () => boolean
  errorProjection?: () => unknown
  /** Cache invalidation is a policy input, separate from async readiness. */
  version: ReturnType<typeof createSignal<number>>
  /** SWR deliberately suppresses loading while a previous value is shown. */
  revalidating: boolean
  /** Compatibility facade for synchronous setup reads using legacy replay. */
  legacyPending: { generation: number; token: PromiseLike<void> } | undefined
  /** Input identity at the time of the last custom-keyed request or mutation. */
  lastArgsKey: unknown
  /** Last seen version for change detection */
  lastVersion: number
  /** Last reset token value for change detection */
  lastReset: unknown
  /** Timestamp when the cached value expires */
  expiresAt: number | undefined
  /** Generation visible to reactive consumers woken by its settlement. */
  publishing: number | undefined
  inFlight: ResourceFlight | undefined
}

interface ResourceFlight {
  cancel(): void
  prefetches?: Set<() => void> | undefined
}

type Delivery<T> = (result: { ok: true; value: T } | { ok: false; error: unknown }) => void

// A transport can ignore its AbortSignal indefinitely. Its promise reactions
// may keep this slot, but must not retain the cache, arguments or readers.
function observeRequest<T>(request: Promise<T>, slot: { current: Delivery<T> | undefined }): void {
  void request.then(
    value => slot.current?.({ ok: true, value }),
    error => slot.current?.({ ok: false, error }),
  )
}

// Older v1 runtimes keep onCleanup registrations until teardown. Sever
// the request reference on completion even when the slot cannot be removed.
function legacyCleanup(release: (() => void) | undefined): () => void {
  const finish = () => {
    const pending = release
    release = undefined
    pending?.()
  }
  onCleanup(finish)
  return finish
}

// Cached requests need no lease (undefined). Only a synchronously
// revoked no-cache lease (null) should prevent the request.
function ownPrefetch<T>(entry: ResourceEntry<T>): (() => void) | undefined | null {
  const release = entry.retain?.()
  if (!release) return
  let finish: (() => void) | undefined | null
  const revoke = () => {
    // Another owner can keep the shared transport pending indefinitely.
    // Discard this registration even when the request itself stays alive.
    if (finish) entry.inFlight?.prefetches?.delete(finish)
    finish = null
    release()
  }
  const handle = entry.source.ownCleanup?.(revoke) ?? legacyCleanup(revoke)
  // A terminal owner runs its cleanup immediately. Do not start or join
  // a transport after losing the lease, even if another reader is active.
  if (finish === null) return null
  finish = handle
  return finish
}

function releasePrefetches(flight: ResourceFlight): void {
  const releases = flight.prefetches
  if (!releases) return
  flight.prefetches = undefined
  for (const release of releases) void Promise.resolve().then(release)
}

// A disposed result or an externally retained abort signal may outlive
// the last reader. Drop inputs needed only to compare live generations.
function disposeEntry<T>(entry: ResourceEntry<T>): void {
  entry.lastArgsKey = undefined
  entry.lastReset = undefined
  entry.legacyPending = undefined
  entry.source.dispose()
}

const defaultCacheOptions: Required<ResourceCacheOptions> = {
  mode: 'memory',
  scope: 'request',
  ttlMs: Number.POSITIVE_INFINITY,
  staleWhileRevalidate: false,
  cacheErrors: false,
  maxEntries: 256,
}

const STRUCTURAL_KEY_PREFIX = '\u0000fict:args:'

/**
 * Deterministic serialization for plain-data args (sorted object keys).
 * Throws on cycles and non-plain objects so the caller can fall back to
 * identity keying.
 */
function stableStringify(value: unknown, seen: WeakSet<object>): string {
  if (value === null) return 'null'
  if (value === undefined) return 'undefined'
  if (typeof value === 'string') return `string:${JSON.stringify(value)}`
  if (typeof value === 'number' || typeof value === 'boolean' || typeof value === 'bigint') {
    // String already distinguishes NaN and both infinities. Keep the signed key
    // for positive infinity and preserve negative zero across conversions.
    const key = Object.is(value, -0) ? '-0' : value === Infinity ? '+Infinity' : String(value)
    return `${typeof value}:${key}`
  }
  if (typeof value !== 'object') {
    throw new Error('non-serializable')
  }
  if (seen.has(value)) throw new Error('cyclic')
  seen.add(value)
  try {
    if (Object.getOwnPropertySymbols(value).length > 0) {
      throw new Error('non-serializable')
    }
    if (Array.isArray(value)) {
      const arrayKeys = Object.keys(value)
      if (
        arrayKeys.some(key => {
          const index = Number(key)
          return (
            !Number.isInteger(index) || index < 0 || index >= value.length || String(index) !== key
          )
        })
      ) {
        throw new Error('non-serializable')
      }
      const items: string[] = []
      for (let i = 0; i < value.length; i++) {
        items.push(
          Object.prototype.hasOwnProperty.call(value, i)
            ? stableStringify(value[i], seen)
            : 'array-hole',
        )
      }
      return `array:[${items.join(',')}]`
    }
    const proto = Object.getPrototypeOf(value)
    if (proto !== Object.prototype && proto !== null) throw new Error('non-plain')
    const keys = Object.keys(value).sort()
    return (
      (proto === null ? 'null-object:{' : 'object:{') +
      keys
        .map(
          key =>
            JSON.stringify(key) +
            ':' +
            stableStringify((value as Record<string, unknown>)[key], seen),
        )
        .join(',') +
      '}'
    )
  } finally {
    seen.delete(value)
  }
}

/**
 * Derive a stable cache key for default (key-less) resources. Plain data
 * objects with equal contents share a key, so fresh `{ id }` literals hit
 * the cache instead of growing it; non-plain or cyclic args fall back to
 * identity keying.
 */
function structuralArgsKey(argsValue: unknown): unknown {
  try {
    return STRUCTURAL_KEY_PREFIX + stableStringify(argsValue, new WeakSet())
  } catch {
    return argsValue
  }
}

/**
 * Create a reactive async data resource.
 *
 * Resources handle async data fetching with automatic caching, cancellation,
 * and optional Suspense integration.
 *
 * @param optionsOrFetcher - A fetcher function or full configuration object
 * @returns A resource factory with read, invalidate, and prefetch methods
 *
 * @example
 * ```tsx
 * import { reactive } from 'fict/advanced'
 * import { resource } from 'fict/plus'
 *
 * // Simple fetcher
 * const userResource = resource(
 *   ({ signal }, userId: string) =>
 *     fetch(`/api/users/${userId}`, { signal }).then(r => r.json())
 * )
 *
 * // With full options
 * const postsResource = resource({
 *   fetch: ({ signal }, userId: string) =>
 *     fetch(`/api/users/${userId}/posts`, { signal }).then(r => r.json()),
 *   suspense: true,
 *   cache: {
 *     ttlMs: 60_000,
 *     staleWhileRevalidate: true,
 *   },
 * })
 *
 * // Usage in component
 * function UserProfile({ userId }: { userId: string }) {
 *   const { data, loading, error, refresh } = userResource.read(reactive(() => userId))
 *
 *   if (loading) return <Spinner />
 *   if (error) return <ErrorMessage error={error} />
 *   return <div>{data.name}</div>
 * }
 * ```
 *
 * @public
 */
export function resource<T, Args = void>(
  optionsOrFetcher:
    | ((ctx: { signal: AbortSignal }, args: Args) => Promise<T>)
    | ResourceOptions<T, Args>,
): Resource<T, Args> {
  const fetcher = typeof optionsOrFetcher === 'function' ? optionsOrFetcher : optionsOrFetcher.fetch
  const useSuspense = typeof optionsOrFetcher === 'object' && !!optionsOrFetcher.suspense
  const cacheOptions: ResourceCacheOptions =
    typeof optionsOrFetcher === 'object' ? (optionsOrFetcher.cache ?? {}) : {}
  const resolvedCacheOptions = { ...defaultCacheOptions, ...cacheOptions }
  type Cache = Map<unknown, ResourceEntry<T>>
  type SSRSession = NonNullable<ReturnType<typeof __fictGetCurrentSSRSession>>

  const sharedCache: Cache = new Map()
  const requestCaches = new WeakMap<SSRSession, Cache>()

  const resolveCache = (): Cache => {
    const session = __fictGetCurrentSSRSession()
    if (resolvedCacheOptions.scope === 'shared') {
      return sharedCache
    }

    if (!session) {
      // An active SSR render without a visible session means its async carrier
      // was lost or is unavailable (for example in an edge fallback). Never
      // fall back to process-wide memory for the default request scope.
      return __fictIsSSRSessionActive() ? new Map() : sharedCache
    }

    let requestCache = requestCaches.get(session)
    if (!requestCache) {
      requestCache = new Map()
      requestCaches.set(session, requestCache)
    }
    return requestCache
  }

  let warnedPlainGetter = false
  const readArgs = (argsAccessor: (() => Args) | Args): Args => {
    if (isReactive(argsAccessor)) return (argsAccessor as () => Args)()
    if (isDev && !warnedPlainGetter && typeof argsAccessor === 'function') {
      // An unmarked function is the argument value itself, not a getter.
      warnedPlainGetter = true
      console.warn(
        '[fict] resource read() or mutate() received a function that is not reactive(); it is passed to the fetcher as the argument value. Wrap a live getter with reactive(() => args), or pass the arguments object.',
      )
    }
    return argsAccessor as Args
  }

  const hasCustomKey = typeof optionsOrFetcher === 'object' && optionsOrFetcher.key !== undefined

  // An argument object (including a store) may change in place. Comparing
  // that object with itself on the next read would lose the previous input.
  // The default cache key already captures this information.
  const captureArgsKey = (args: Args) => (hasCustomKey ? structuralArgsKey(args) : undefined)

  const computeKey = (argsValue: Args): unknown => {
    if (hasCustomKey) {
      const key = (optionsOrFetcher as ResourceOptions<T, Args>).key
      return structuralArgsKey(
        typeof key === 'function' ? (key as (args: Args) => unknown)(argsValue) : key,
      )
    }
    return structuralArgsKey(argsValue)
  }

  const readResetToken = (): unknown => {
    if (typeof optionsOrFetcher !== 'object') return undefined
    const reset = optionsOrFetcher.reset
    if (isReactive(reset)) {
      return (reset as () => unknown)()
    }
    return reset
  }

  const evictOverflowEntries = (cache: Cache, protectedEntry?: ResourceEntry<T>) => {
    const maxEntries = resolvedCacheOptions.maxEntries
    if (!Number.isFinite(maxEntries) || maxEntries <= 0) return
    if (cache.size <= maxEntries) return
    for (const [entryKey, entry] of cache) {
      if (cache.size <= maxEntries) break
      // Never evict entries with work in progress.
      if (entry === protectedEntry || entry.inFlight || entry.publishing !== undefined) continue
      cache.delete(entryKey)
      // Settled entries have no transport or upstream subscriptions to release.
      // Existing readers still own their snapshot, including a cached error;
      // removing lookup ownership must not turn that snapshot into disposed data.
    }
  }

  const ensureEntry = (cache: Cache, key: unknown): ResourceEntry<T> => {
    let state = cache.get(key)
    if (state) {
      // Refresh recency so eviction drops the least-recently-used entries.
      cache.delete(key)
      cache.set(key, state)
      return state
    }
    state = {
      source: __fictCreateAsyncSource<T>(),
      replayOwners: 0,
      version: createSignal(0),
      revalidating: false,
      legacyPending: undefined,
      lastArgsKey: undefined,
      lastVersion: -1,
      lastReset: undefined,
      expiresAt: undefined,
      publishing: undefined,
      inFlight: undefined,
    }
    if (resolvedCacheOptions.mode === 'none') {
      const entry = state
      let owners = 0
      entry.retain = () => {
        owners++
        let released = false
        return () => {
          if (released) return
          released = true
          if (--owners) return
          // An abort listener may synchronously start a new reader for this key.
          // Remove lookup ownership before invoking user transport callbacks.
          if (cache.get(key) === entry) cache.delete(key)
          try {
            entry.inFlight?.cancel()
          } finally {
            disposeEntry(entry)
          }
        }
      }
    }
    cache.set(key, state)
    // The caller may start work on this new entry immediately after return.
    // Do not evict it in the brief interval before inFlight is assigned.
    evictOverflowEntries(cache, state)
    return state
  }

  const isExpired = (entry: ResourceEntry<T>): boolean => {
    if (resolvedCacheOptions.mode === 'none') return true
    if (!Number.isFinite(resolvedCacheOptions.ttlMs)) return false
    if (entry.expiresAt === undefined) return false
    return entry.expiresAt <= Date.now()
  }

  const markExpiry = (entry: ResourceEntry<T>) => {
    if (resolvedCacheOptions.mode === 'none') {
      entry.expiresAt = Date.now() - 1
      return
    }
    entry.expiresAt = Number.isFinite(resolvedCacheOptions.ttlMs)
      ? Date.now() + resolvedCacheOptions.ttlMs
      : undefined
  }

  const legacyToken = (entry: ResourceEntry<T>): PromiseLike<void> => {
    const snapshot = entry.source.peek()
    if (!snapshot.pending) throw new Error('[fict] Resource has no pending generation.')
    if (entry.legacyPending?.generation === snapshot.generation) return entry.legacyPending.token
    const pending = snapshot.pending
    // This adapter is allocated only for legacy setup reads. The graph's token
    // never rejects; legacy Suspense expects an error delivered to its handler.
    const token: PromiseLike<void> = {
      then: (resolve, reject) =>
        pending
          .then(() => {
            const current = entry.source.peek()
            if (current.generation === snapshot.generation && current.status === 'errored')
              throw current.error
          })
          .then(resolve, reject),
    }
    entry.legacyPending = { generation: snapshot.generation, token }
    if (entry.retain) {
      const retain = entry.retain
      __fictOwnSuspenseToken(token, () => {
        const release = retain()
        entry.replayOwners++
        let released = false
        return () => {
          if (released) return
          released = true
          entry.replayOwners--
          release()
        }
      })
    }
    return token
  }

  const startFetch = (
    cache: Cache,
    entry: ResourceEntry<T>,
    args: Args,
    options: {
      isRevalidating: boolean
      clearValue: boolean
      prefetch: (() => void) | undefined
    },
  ) => {
    const controller = new AbortController()
    entry.revalidating = options.isRevalidating
    const currentGen = entry.source.begin(!options.clearValue)
    entry.legacyPending = undefined

    const slot: { current: Delivery<T> | undefined } = {
      current(result) {
        // Retire the transport in the same reaction that publishes its result.
        // A retry can run before a chained catch/finally microtask would clear it.
        slot.current = undefined
        releasePrefetches(flight)
        if (entry.inFlight !== flight) return
        entry.inFlight = undefined
        try {
          if (entry.source.peek().generation !== currentGen) return
          entry.publishing = currentGen
          if (result.ok || resolvedCacheOptions.cacheErrors) markExpiry(entry)
          else entry.expiresAt = Date.now() - 1
          if (result.ok) entry.source.resolve(currentGen, result.value)
          else entry.source.reject(currentGen, result.error)
        } finally {
          // Let the scheduled reactive flush consume this snapshot before
          // expiring or evicting it. Independent reads can already retry.
          void Promise.resolve().then(() => {
            if (entry.publishing === currentGen) entry.publishing = undefined
            evictOverflowEntries(cache)
          })
        }
      },
    }
    const flight: ResourceFlight = {
      prefetches: options.prefetch && new Set([options.prefetch]),
      cancel() {
        if (entry.inFlight !== flight) return
        entry.inFlight = undefined
        slot.current = undefined
        releasePrefetches(flight)
        controller.abort()
      },
    }
    // A synchronous fetcher may start another reader or invalidate this one.
    entry.inFlight = flight
    let request: Promise<T>
    try {
      request = Promise.resolve(fetcher({ signal: controller.signal }, args))
    } catch (err) {
      request = Promise.reject(err)
    }

    observeRequest(request, slot)
  }

  const invalidateEntry = (entry: ResourceEntry<T>) => {
    entry.inFlight?.cancel()
    disposeEntry(entry)
    entry.version(untrack(() => entry.version()) + 1)
    entry.expiresAt = Date.now() - 1
  }

  function invalidate(key?: unknown) {
    const cache = resolveCache()
    if (arguments.length === 0) {
      // Aborting can synchronously start a new request for the same key.
      // Retire only the entries owned by this call.
      const entries = Array.from(cache.values())
      cache.clear()
      entries.forEach(invalidateEntry)
      return
    }
    const normalizedKey = structuralArgsKey(key)
    const entry = cache.get(normalizedKey)
    if (entry) {
      cache.delete(normalizedKey)
      invalidateEntry(entry)
    }
  }

  const ensureRequest = (
    cache: Cache,
    entry: ResourceEntry<T>,
    args: Args,
    mode: 'read' | 'prefetch' | 'consumer',
  ) => {
    if (mode === 'prefetch' && entry.inFlight) {
      // A prefetch can join pending work but cannot change its inputs.
      const release = ownPrefetch(entry)
      if (release) (entry.inFlight.prefetches ??= new Set()).add(release)
      return
    }

    const state = entry.source.peek()
    const version = entry.version()
    const argsKey = captureArgsKey(args)
    const resetToken = readResetToken()
    if (state.status === 'disposed' || entry.source.peek() !== state) return
    const resetChanged = !Object.is(entry.lastReset, resetToken)
    const changed = resetChanged || entry.lastVersion !== version || entry.lastArgsKey !== argsKey
    const publishing = mode === 'consumer' && entry.publishing === state.generation
    if (!changed && (entry.inFlight || publishing)) return

    // Legacy setup retries retain resolved values across Suspense waterfalls.
    const hasData = state.hasValue && state.status !== 'errored'
    const expired = isExpired(entry) && !(entry.replayOwners && hasData)
    const cached = hasData || (state.status === 'errored' && resolvedCacheOptions.cacheErrors)
    if (cached && !changed && !expired) return

    // Snapshot potentially throwing inputs before acquiring a no-cache lease.
    const prefetch = mode === 'prefetch' ? ownPrefetch(entry) : undefined
    if (prefetch === null) return
    entry.lastArgsKey = argsKey
    entry.lastVersion = version
    entry.lastReset = resetToken
    entry.inFlight?.cancel()
    // An abort listener can invalidate this entry or start a successor.
    if (entry.source.peek() !== state) return
    if (resetChanged) entry.expiresAt = Date.now() - 1
    startFetch(cache, entry, args, {
      clearValue: resetChanged,
      isRevalidating: !changed && hasData && expired && resolvedCacheOptions.staleWhileRevalidate,
      prefetch,
    })
  }

  // An imperative operation may be the only owner of a no-cache entry.
  // A reader or pending prefetch keeps its own lease beyond this call.
  const withEntry = (cache: Cache, key: unknown, run: (entry: ResourceEntry<T>) => void) => {
    const entry = ensureEntry(cache, key)
    const release = entry.retain?.()
    try {
      run(entry)
    } finally {
      release?.()
    }
  }

  function prefetch(args: Args, keyOverride?: unknown) {
    const cache = resolveCache()
    const key = arguments.length >= 2 ? structuralArgsKey(keyOverride) : computeKey(args)
    // Only read() subscribes to reset, version and custom-keyed argument fields.
    withEntry(cache, key, entry => untrack(() => ensureRequest(cache, entry, args, 'prefetch')))
  }

  const mutate = (
    argsAccessor: (() => Args) | Args,
    value: T | ((prev: T | undefined) => T),
    options?: { key?: unknown; revalidate?: boolean },
  ) => {
    const cache = resolveCache()
    const args = readArgs(argsAccessor)
    const hasKeyOverride = !!options && Object.prototype.hasOwnProperty.call(options, 'key')
    const key = hasKeyOverride ? structuralArgsKey(options.key) : computeKey(args)
    withEntry(cache, key, entry => {
      const argsKey = untrack(() => captureArgsKey(args))
      const resetToken = untrack(readResetToken)
      const previous = entry.source.peek()
      const prevValue =
        previous.hasValue && previous.status !== 'errored' ? previous.value : undefined
      const nextValue =
        typeof value === 'function' ? (value as (prev: T | undefined) => T)(prevValue) : value

      // Both the updater and abort listeners run synchronously. If either
      // replaced or disposed this snapshot, the nested operation owns the key.
      if (previous.status === 'disposed' || entry.source.peek() !== previous) return
      entry.inFlight?.cancel()
      if (entry.source.peek() !== previous) return
      const generation = entry.source.begin()
      entry.revalidating = false
      entry.source.resolve(generation, nextValue)
      markExpiry(entry)
      entry.lastArgsKey = argsKey
      entry.lastVersion = untrack(() => entry.version())
      entry.lastReset = resetToken

      if (options?.revalidate) {
        entry.version(untrack(() => entry.version()) + 1)
      }
    })
  }

  const api: Resource<T, Args> = {
    read(argsAccessor: (() => Args) | Args): ResourceResult<T> {
      // Capture the active request cache once. Reactive re-runs may happen
      // after the synchronous SSR session stack has unwound, but they still
      // belong to the request that created this read.
      const cache = resolveCache()
      // Capture the caller before entering the resource's own tracking effect.
      const consumer = __fictIsAsyncConsumer()
      const entryRef = createSignal<ResourceEntry<T> | null>(null)

      createEffect(() => {
        const args = readArgs(argsAccessor)
        const key = computeKey(args)
        const entry = ensureEntry(cache, key)
        const release = entry.retain?.()
        if (release) onCleanup(release)
        entryRef(entry)
        ensureRequest(cache, entry, args, consumer ? 'consumer' : 'read')
        const releaseTransition = entry.source.trackTransitions()
        if (releaseTransition) onCleanup(releaseTransition)
      })

      // Commit the initial reference even when its first read happens during
      // cleanup, where signals correctly expose stored rather than pending data.
      untrack(() => entryRef())

      return {
        get data() {
          const entry = entryRef()
          if (!entry) return undefined
          const reactiveConsumer = __fictIsAsyncConsumer()
          entry.dataProjection ??= entry.source.derive(() => {
            const state = entry.source.state()
            if (
              useSuspense &&
              (!state.hasValue || state.status === 'errored') &&
              (state.pending || state.status === 'errored')
            )
              return entry.source.read()
            return state.hasValue && state.status !== 'errored' ? state.value : undefined
          })
          try {
            return entry.dataProjection()
          } catch (error) {
            const state = entry.source.peek()
            if (!reactiveConsumer) {
              if (state.pending) throw legacyToken(entry)
              if (state.status === 'errored') return undefined
            }
            throw error
          }
        },
        get loading() {
          const entry = entryRef()
          if (!entry) return false
          entry.loadingProjection ??= entry.source.derive(
            () => !!entry.source.state().pending && !entry.revalidating,
          )
          return entry.loadingProjection()
        },
        get error() {
          const entry = entryRef()
          if (!entry) return undefined
          entry.errorProjection ??= entry.source.derive(() => {
            const state = entry.source.state()
            return state.status === 'errored' ? state.error : undefined
          })
          return entry.errorProjection()
        },
        refresh: () => {
          const entry = untrack(() => entryRef())
          if (entry) entry.version(untrack(() => entry.version()) + 1)
        },
      }
    },
    invalidate,
    prefetch,
    mutate,
  }
  // A compiler-generated getter belongs to the original read implementation.
  // A replacement method still receives the authored value and receiver.
  const originalRead = api.read
  Object.defineProperty(api, '__fictReadLive', {
    value(evaluate: () => Args) {
      const method = api.read
      if (method !== originalRead) return method.call(api, evaluate())
      return originalRead.call(
        api,
        reactive(() => readArgs(evaluate())),
      )
    },
  })
  return api
}
