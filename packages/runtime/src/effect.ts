import { isAsyncPending } from './async-state'
import { unregisterCleanup, disposeRegistration, cleanupIndex } from './cleanup-list'
import {
  currentRoot,
  handleError,
  handleSuspend,
  inheritedRank,
  onMount,
  registerManagedEffectCleanup,
  runCleanupList,
  withEffectCleanups,
  type EffectCleanupScope,
  type RootContext,
} from './lifecycle'
import { scopeHost } from './resume-context'
import {
  attachEffect,
  initialPostEffect,
  startEffect,
  skipCommit,
  disposeEffectNode,
  isAsyncRejection,
  type EffectNode,
  type EffectOptions,
  type Link,
} from './signal'
import type { Cleanup } from './types'

/**
 * Effect callback run synchronously; async callbacks are not tracked after the first await.
 * TypeScript will reject `async () => {}` here—split async work or read signals before awaiting.
 */
export type Effect = () => void | Cleanup

const noopCleanup = () => {}

export function handleEffectFailure(err: unknown, root: RootContext | undefined): void {
  if (isAsyncRejection(err)) {
    if (handleError(err, { source: 'effect' }, root)) return
    throw err
  }
  if (isAsyncPending(err)) {
    handleSuspend(err, root)
    return
  }
  if (handleSuspend(err as Parameters<typeof handleSuspend>[0], root)) return
  if (handleError(err, { source: 'effect' }, root)) return
  throw err
}

// A binding is both a graph node and the owner of its current cleanup list.
// Keeping the operations on shared functions avoids per-binding closures for
// preparation, commit, cleanup, final disposal and the graph disposer.
type Commit<T> = (value: T) => void | Cleanup
// Only internal DOM writers receive this state. A user commit still receives
// just its value. Keeping it on the effect gives each writer a private cache.
interface WriteState {
  previous: unknown
}
export type Write<T, S> = (target: S, value: T, state: WriteState) => void

// The graph and cleanup list share the node. A retained stop handle keeps
// only this revocable pointer, even if one of the cleanups throws.
interface StopHandle {
  node: { [disposeRegistration](): void } | undefined
}

function stop(this: StopHandle): void {
  this.node?.[disposeRegistration]()
}

// -1 means a live effect with no cleanup-list slot. Revoke the registration
// before user cleanup, even when the graph itself is still running the body.
const released = -2

// An owned DOM effect usually allocates neither a stop handle nor
// cleanup storage. Shadow these defaults only for the effects that do.
export const ManagedEffect = /* @__PURE__ */ (() => {
  class ManagedEffect<T, S = never> implements EffectNode, EffectCleanupScope {
    root = currentRoot
    flags = 0
    deps: Link | undefined = undefined
    depsTail: Link | undefined = undefined
    subs: Link | undefined = undefined
    declare cleanups: EffectCleanupScope['cleanups']
    // Root-owned effects already have a root pointer. Only a nested
    // cleanup scope needs a distinct owner. Nonnegative indices are cleanup-list slots.
    declare owner: EffectCleanupScope | undefined;
    [cleanupIndex] = -1
    declare handle: StopHandle | undefined
    declare previous: unknown
    declare input: unknown
    declare rank: number

    // A queued node can outlive its owner. Reserve null for a revoked
    // commit so the live binding needs no separate disposal flag.
    get disposed() {
      return this.commit === null
    }
    set disposed(value: boolean) {
      if (value) {
        this.commit = null
        this.body = noopCleanup
        this.read = undefined
        if (this.input !== undefined) this.input = undefined
        if (this.previous !== undefined) this.previous = undefined
      }
    }

    get onDispose(): this | undefined {
      return this[cleanupIndex] === released ? undefined : this
    }

    constructor(
      public body: Effect | S,
      public read: ((input?: unknown) => T) | undefined,
      public commit: Commit<T> | Write<T, S> | undefined | null,
    ) {
      const rank = inheritedRank()
      if (rank) this.rank = rank
    }

    // A live reader never changes. Its presence already tells us whether
    // to prepare a value, so no effect needs a second function slot.
    get prepare(): EffectNode['prepare'] {
      return this.read && prepareRun
    }

    readValue(): T {
      const read = this.read!
      return read()
    }

    runCleanup(root = this.root): void {
      const pending = this.cleanups
      if (pending) {
        this.cleanups = undefined
        runCleanupList(pending, root, this)
      }
    }

    fn(value?: unknown): void {
      if (!this.onDispose) return
      const root = this.root
      try {
        withEffectCleanups(this, commitRun, value)
      } finally {
        // Self-disposal can be followed by a late cleanup returned by the body.
        if (!this.onDispose) this.runCleanup(root)
      }
    }

    [disposeRegistration](): void {
      const index = this[cleanupIndex]
      if (index === released) return
      this[cleanupIndex] = released
      if (this.handle) this.handle.node = undefined
      if (index >= 0 && !this.root?.destroying) {
        unregisterCleanup(this.owner ?? this.root, index, this)
      }
      if (this.owner) this.owner = undefined
      try {
        this.runCleanup()
      } finally {
        // The scheduler may hold a stopped node until the batch drains.
        // Only in-flight calls need the root for late cleanups or failures.
        this.root = undefined
        if (!this.disposed) disposeEffectNode(this)
      }
    }
  }

  Object.assign(ManagedEffect.prototype, {
    cleanups: undefined,
    handle: undefined,
    previous: undefined,
    input: undefined,
    owner: undefined,
    rank: 0,
  })

  return ManagedEffect
})()
export type ManagedEffect<T, S = never> = InstanceType<typeof ManagedEffect<T, S>>

function prepareRun<T>(this: ManagedEffect<T>): T | typeof skipCommit {
  if (!this.onDispose) return skipCommit
  const root = this.root
  try {
    return this.readValue()
  } catch (err) {
    handleEffectFailure(err, root)
    return skipCommit
  }
}

function commitRun<T, S>(node: ManagedEffect<T, S>, value: unknown): void {
  // User callbacks are ordinary function calls. Never expose the graph node
  // as their receiver or pass the prepared value to a plain effect.
  const { body, commit, root } = node
  try {
    if (commit && body !== noopCleanup) {
      ;(commit as Write<T, S>)(body as S, value as T, node)
      return
    }
    const cleanup = commit ? (commit as Commit<T>)(value as T) : (body as Effect)()
    if (typeof cleanup === 'function') (node.cleanups ??= []).push(cleanup)
  } catch (err) {
    handleEffectFailure(err, root)
  }
}

function createManagedEffect<T = void, S = never>(
  fn: Effect | S,
  options?: EffectOptions,
  releaseUnobserved = false,
  prepare?: () => T,
  commit?: Commit<T> | Write<T, S>,
  ownerOnly = false,
): () => void {
  return mountManagedEffect(
    new ManagedEffect<T, S>(fn, prepare, commit),
    options,
    releaseUnobserved,
    ownerOnly,
  )
}

export function mountManagedEffect<T, S>(
  node: ManagedEffect<T, S>,
  options: EffectOptions | undefined,
  releaseUnobserved: boolean,
  ownerOnly: boolean,
): () => void {
  if (!startEffect(node, options, releaseUnobserved ? node : undefined, true) || node.disposed) {
    return noopCleanup
  }
  return ownManagedEffect(node, ownerOnly)
}

function ownManagedEffect<T, S>(node: ManagedEffect<T, S>, ownerOnly: boolean): () => void {
  const owner = registerManagedEffectCleanup(node)
  // A terminal root can run the cleanup synchronously during registration.
  if (node.disposed) return noopCleanup
  if (owner) {
    if (owner !== node.root) node.owner = owner
    node[cleanupIndex] = owner.cleanups!.length - 1
  }
  // Generated template statements discard the result. Their graph and
  // lifecycle owners still perform exactly the same cleanup.
  if (owner && ownerOnly === true) return noopCleanup
  node.handle = { node }
  return stop.bind(node.handle)
}

/**
 * Run a tracked callback, cleaning up the previous attempt before each rerun.
 * The first run is part of the call: during setup, no element exists yet.
 * Local branches and catches own unavailable reads. Use createAsyncEffect when
 * committed work must survive until a complete preparation succeeds.
 */
export function createEffect(fn: Effect, options?: EffectOptions): () => void {
  return createManagedEffect(fn, options)
}

export function createRenderEffect(fn: Effect, options?: EffectOptions): () => void {
  return createManagedEffect(fn, options, true)
}

/**
 * The compiler emits this for the effect macro. The first run waits until the
 * DOM of the current root is mounted and its refs are set. A change runs it
 * again after the DOM bindings for that change.
 */
export function createPostEffect(fn: Effect, options?: EffectOptions): () => void {
  const node = new ManagedEffect<void>(fn, undefined, undefined)
  node.rank++
  attachEffect(node, options, true)
  const dispose = ownManagedEffect(node, false)
  onMount(initialPostEffect(node, !scopeHost?.isSSR()))
  return dispose
}

/** Internal one-node binding: track the value before replacing committed work. */
export function createRenderBinding<T>(
  prepare: () => T,
  commit: (value: T) => void | Cleanup,
  options?: EffectOptions,
  ownerOnly = false,
): () => void {
  // Keep preparation and commit in the managed owner without allocating a
  // separate value cell and two forwarding closures for every DOM binding.
  return createManagedEffect<T>(noopCleanup, options, true, prepare, commit, ownerOnly)
}

/** Share a DOM writer without allocating a forwarding closure per binding. */
export function createTargetBinding<T, S extends object>(
  prepare: () => T,
  target: S,
  write: Write<T, S>,
  ownerOnly = false,
): Cleanup {
  return createManagedEffect<T, S>(target, undefined, true, prepare, write, ownerOnly)
}

/** Internal views which prepare their own roots/DOM before committing them. */
export function createRenderTransaction(fn: Effect): () => void {
  return createManagedEffect(fn, undefined, true, noopCleanup)
}
