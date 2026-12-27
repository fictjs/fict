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
const hasOwn = Object.prototype.hasOwnProperty

/**
 * Deterministic serialization for plain-data args (sorted object keys).
 * Throws on cycles and non-plain objects so the caller can fall back to
 * identity keying.
 */
function stableStringify(value: unknown, seen: WeakSet<object>): string {
  if (value === null) return 'null'
  if (value === undefined) return 'undefined'
  const type = typeof value
  if (type === 'string') return `string:${JSON.stringify(value)}`
  if (type === 'number' || type === 'boolean' || type === 'bigint') {
    const key = Object.is(value, -0) ? '-0' : value === Infinity ? '+Infinity' : String(value)
    return `${type}:${key}`
  }
  if (type !== 'object' || seen.has(value as object)) throw 0
  const obj = value as object
  seen.add(obj)
  try {
    if (Object.getOwnPropertySymbols(obj).length) throw 0
    if (Array.isArray(obj)) {
      for (const key of Object.keys(obj)) {
        const index = Number(key)
        if (!Number.isInteger(index) || index < 0 || index >= obj.length || String(index) !== key)
          throw 0
      }
      const items: string[] = []
      for (let i = 0; i < obj.length; i++) {
        items.push(hasOwn.call(obj, i) ? stableStringify(obj[i], seen) : 'array-hole')
      }
      return `array:[${items.join(',')}]`
    }
    const proto = Object.getPrototypeOf(obj)
    if (proto !== Object.prototype && proto !== null) throw 0
    const record = obj as Record<string, unknown>
    return (
      (proto === null ? 'null-object:{' : 'object:{') +
      Object.keys(record)
        .sort()
        .map(key => `${JSON.stringify(key)}:${stableStringify(record[key], seen)}`)
        .join(',') +
      '}'
    )
  } finally {
    seen.delete(obj)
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
  const opts = typeof optionsOrFetcher === 'object' ? optionsOrFetcher : undefined
  const fetcher = opts
    ? opts.fetch
    : (optionsOrFetcher as (ctx: { signal: AbortSignal }, args: Args) => Promise<T>)
  const useSuspense = !!opts?.suspense
  const { mode, scope, ttlMs, staleWhileRevalidate, cacheErrors, maxEntries } = {
    ...defaultCacheOptions,
    ...opts?.cache,
  }
  const isNoCache = mode === 'none'
  const finiteTtl = Number.isFinite(ttlMs)
  const finiteMax = Number.isFinite(maxEntries) && maxEntries > 0
  type Cache = Map<unknown, ResourceEntry<T>>
  type SSRSession = NonNullable<ReturnType<typeof __fictGetCurrentSSRSession>>

  const sharedCache: Cache = new Map()
  const requestCaches = new WeakMap<SSRSession, Cache>()
  const bumpVersion = (entry: ResourceEntry<T>) => entry.version(untrack(entry.version) + 1)
  const expire = (entry: ResourceEntry<T>) => {
    entry.expiresAt = Date.now() - 1
  }

  const resolveCache = (): Cache => {
    if (scope === 'shared') return sharedCache
    const session = __fictGetCurrentSSRSession()
    if (!session) return __fictIsSSRSessionActive() ? new Map() : sharedCache
    let requestCache = requestCaches.get(session)
    if (!requestCache) requestCaches.set(session, (requestCache = new Map()))
    return requestCache
  }

  let warnedPlainGetter = false
  const readArgs = (argsAccessor: (() => Args) | Args): Args => {
    if (isReactive(argsAccessor)) return (argsAccessor as () => Args)()
    if (isDev && !warnedPlainGetter && typeof argsAccessor === 'function') {
      warnedPlainGetter = true
      console.warn(
        '[fict] resource read() or mutate() received a function that is not reactive(); it is passed to the fetcher as the argument value. Wrap a live getter with reactive(() => args), or pass the arguments object.',
      )
    }
    return argsAccessor as Args
  }

  // A getter can change between operations, even when initially undefined.
  // Read it inside the consumer's tracking effect, once per key resolution.
  const hasCustomKey = opts && 'key' in opts
  const captureArgsKey = (args: Args) => (hasCustomKey ? structuralArgsKey(args) : undefined)
  const computeKey = (args: Args): unknown => {
    const key = opts?.key
    return structuralArgsKey(typeof key === 'function' ? key(args) : key === undefined ? args : key)
  }

  const readResetToken = (): unknown => {
    const reset = opts?.reset
    return isReactive(reset) ? (reset as () => unknown)() : reset
  }

  const evictOverflowEntries = (cache: Cache, protectedEntry?: ResourceEntry<T>) => {
    if (!finiteMax || cache.size <= maxEntries) return
    for (const [entryKey, entry] of cache) {
      if (cache.size <= maxEntries) break
      if (entry === protectedEntry || entry.inFlight || entry.publishing !== undefined) continue
      cache.delete(entryKey)
    }
  }

  const ensureEntry = (cache: Cache, key: unknown): ResourceEntry<T> => {
    let state = cache.get(key)
    if (state) {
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
    if (isNoCache) {
      const entry = state
      let owners = 0
      entry.retain = () => {
        owners++
        let released = false
        return () => {
          if (released) return
          released = true
          if (--owners) return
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
    evictOverflowEntries(cache, state)
    return state
  }

  const isExpired = (entry: ResourceEntry<T>): boolean =>
    isNoCache || (finiteTtl && entry.expiresAt !== undefined && entry.expiresAt <= Date.now())

  const markExpiry = (entry: ResourceEntry<T>) => {
    entry.expiresAt = isNoCache ? Date.now() - 1 : finiteTtl ? Date.now() + ttlMs : undefined
  }

  const legacyToken = (entry: ResourceEntry<T>): PromiseLike<void> => {
    const snapshot = entry.source.peek()
    if (!snapshot.pending) throw new Error('[fict] Resource has no pending generation.')
    if (entry.legacyPending?.generation === snapshot.generation) return entry.legacyPending.token
    const pending = snapshot.pending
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
    isRevalidating: boolean,
    clearValue: boolean,
    prefetch: (() => void) | undefined,
  ) => {
    const controller = new AbortController()
    entry.revalidating = isRevalidating
    const currentGen = entry.source.begin(!clearValue)
    entry.legacyPending = undefined

    const slot: { current: Delivery<T> | undefined } = {
      current(result) {
        slot.current = undefined
        releasePrefetches(flight)
        if (entry.inFlight !== flight) return
        entry.inFlight = undefined
        try {
          if (entry.source.peek().generation !== currentGen) return
          entry.publishing = currentGen
          if (result.ok || cacheErrors) markExpiry(entry)
          else expire(entry)
          if (result.ok) entry.source.resolve(currentGen, result.value)
          else entry.source.reject(currentGen, result.error)
        } finally {
          void Promise.resolve().then(() => {
            if (entry.publishing === currentGen) entry.publishing = undefined
            evictOverflowEntries(cache)
          })
        }
      },
    }
    const flight: ResourceFlight = {
      prefetches: prefetch && new Set([prefetch]),
      cancel() {
        if (entry.inFlight !== flight) return
        entry.inFlight = undefined
        slot.current = undefined
        releasePrefetches(flight)
        controller.abort()
      },
    }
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
    bumpVersion(entry)
    expire(entry)
  }

  function invalidate(key?: unknown) {
    const cache = resolveCache()
    if (!arguments.length) {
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
    if (
      !changed &&
      (entry.inFlight || (mode === 'consumer' && entry.publishing === state.generation))
    )
      return

    const hasData = state.hasValue && state.status !== 'errored'
    const expired = isExpired(entry) && !(entry.replayOwners && hasData)
    if ((hasData || (state.status === 'errored' && cacheErrors)) && !changed && !expired) return

    const prefetch = mode === 'prefetch' ? ownPrefetch(entry) : undefined
    if (prefetch === null) return
    entry.lastArgsKey = argsKey
    entry.lastVersion = version
    entry.lastReset = resetToken
    entry.inFlight?.cancel()
    if (entry.source.peek() !== state) return
    if (resetChanged) expire(entry)
    startFetch(
      cache,
      entry,
      args,
      !changed && hasData && expired && staleWhileRevalidate,
      resetChanged,
      prefetch,
    )
  }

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
    withEntry(cache, key, entry => untrack(() => ensureRequest(cache, entry, args, 'prefetch')))
  }

  const mutate = (
    argsAccessor: (() => Args) | Args,
    value: T | ((prev: T | undefined) => T),
    options?: { key?: unknown; revalidate?: boolean },
  ) => {
    const cache = resolveCache()
    const args = readArgs(argsAccessor)
    const key =
      options && hasOwn.call(options, 'key') ? structuralArgsKey(options.key) : computeKey(args)
    withEntry(cache, key, entry => {
      const argsKey = untrack(() => captureArgsKey(args))
      const resetToken = untrack(readResetToken)
      const previous = entry.source.peek()
      const prevValue =
        previous.hasValue && previous.status !== 'errored' ? previous.value : undefined
      const nextValue =
        typeof value === 'function' ? (value as (prev: T | undefined) => T)(prevValue) : value

      if (previous.status === 'disposed' || entry.source.peek() !== previous) return
      entry.inFlight?.cancel()
      if (entry.source.peek() !== previous) return
      const generation = entry.source.begin()
      entry.revalidating = false
      entry.source.resolve(generation, nextValue)
      markExpiry(entry)
      entry.lastArgsKey = argsKey
      entry.lastVersion = untrack(entry.version)
      entry.lastReset = resetToken

      if (options?.revalidate) bumpVersion(entry)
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
          const entry = untrack(entryRef)
          if (entry) bumpVersion(entry)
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
