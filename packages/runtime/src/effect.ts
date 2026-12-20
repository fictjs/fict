import { isAsyncPending } from './async-state'
import { unregisterCleanup, disposeRegistration } from './cleanup-list'
import { firstNeighbors, initialLink } from './initial-link'
import {
  getCurrentRoot,
  handleError,
  handleSuspend,
  registerManagedEffectCleanup,
  runCleanupList,
  withEffectCleanups,
  type EffectCleanupScope,
  type RootContext,
} from './lifecycle'
import {
  startEffect,
  skipCommit,
  disposeEffectNode,
  isAsyncRejection,
  type EffectNode,
  type EffectOptions,
  type Link,
  type ReactiveNode,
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
type Write<T, S> = (target: S, value: T, state: WriteState) => void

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
const ManagedEffect = /* @__PURE__ */ (() => {
  class ManagedEffect<T, S = never> implements EffectNode, EffectCleanupScope {
    root = getCurrentRoot()
    flags = 0
    deps: Link | undefined = undefined
    depsTail: Link | undefined = undefined
    subs: Link | undefined = undefined
    declare cleanups: EffectCleanupScope['cleanups']
    // Root-owned effects already have a root pointer. Only a nested
    // cleanup scope needs a distinct owner. Nonnegative indices are cleanup-list slots.
    declare owner: EffectCleanupScope | undefined
    index = -1
    declare handle: StopHandle | undefined
    declare previous: unknown
    declare input: unknown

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
      return this.index === released ? undefined : this
    }

    constructor(
      public body: Effect | S,
      public read: ((input?: unknown) => T) | undefined,
      public commit: Commit<T> | Write<T, S> | undefined | null,
    ) {}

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
        runCleanupList(pending, root)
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
      const index = this.index
      if (index === released) return
      this.index = released
      if (this.handle) this.handle.node = undefined
      if (index >= 0 && !this.root?.destroying) {
        const list = (this.owner ?? this.root)?.cleanups
        if (list) unregisterCleanup(list, index, this)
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
  })

  return ManagedEffect
})()
type ManagedEffect<T, S = never> = InstanceType<typeof ManagedEffect<T, S>>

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

function mountManagedEffect<T, S>(
  node: ManagedEffect<T, S>,
  options: EffectOptions | undefined,
  releaseUnobserved: boolean,
  ownerOnly: boolean,
): () => void {
  if (!startEffect(node, options, releaseUnobserved ? node : undefined, true) || node.disposed) {
    return noopCleanup
  }
  const owner = registerManagedEffectCleanup(node)
  // A terminal root can run the cleanup synchronously during registration.
  if (node.disposed) return noopCleanup
  if (owner) {
    if (owner !== node.root) node.owner = owner
    node.index = owner.cleanups!.length - 1
  }
  // Generated template statements discard the result. Their graph and
  // lifecycle owners still perform exactly the same cleanup.
  if (owner && ownerOnly === true) return noopCleanup
  node.handle = { node }
  return stop.bind(node.handle)
}

/**
 * Run a tracked callback, cleaning up the previous attempt before each rerun.
 * Local branches and catches own unavailable reads. Use createAsyncEffect when
 * committed work must survive until a complete preparation succeeds.
 */
export function createEffect(fn: Effect, options?: EffectOptions): () => void {
  return createManagedEffect(fn, options)
}

export function createRenderEffect(fn: Effect, options?: EffectOptions): () => void {
  return createManagedEffect(fn, options, true)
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

// Keep the extra input on a distinct layout. Ordinary effects allocated
// before a list should neither reserve this slot nor force every row to
// grow a property backing store for it.
const SnapshotEffect = /* @__PURE__ */ (() => {
  class SnapshotEffect<T, S> extends ManagedEffect<T, S> implements Link {
    // A projection commonly reads just one source. Its first edge can use
    // the binding itself as the subscriber, with room to grow on either axis.
    version = -1
    dep: ReactiveNode = this
    prevSub: Link | undefined = undefined
    declare prevDep: Link | undefined
    declare nextDep: Link | undefined
    declare nextSub: Link | undefined
    // Reserve the cache slot on this layout. Repeated text bindings should
    // not allocate an extra property store on their first write.
    override previous: unknown = undefined

    get sub(): this {
      return this
    }

    get [initialLink](): Link | undefined {
      return this.version === -1 ? this : undefined
    }

    constructor(
      target: S,
      read: (input?: unknown) => T,
      write: Write<T, S>,
      public override input: unknown,
    ) {
      super(target, read, write)
    }

    override readValue(): T {
      const read = this.read!
      return read(this.input)
    }
  }

  Object.assign(SnapshotEffect.prototype, firstNeighbors)
  return SnapshotEffect
})()

/** A compiler-proven one-parameter reader shared by independent row owners. */
export function createSnapshotBinding<I, T, S extends object>(
  read: (item: I) => T,
  input: I,
  target: S,
  write: Write<T, S>,
): void {
  const node = new SnapshotEffect<T, S>(target, read as (input?: unknown) => T, write, input)
  mountManagedEffect(node, undefined, true, true)
}

/** Internal views which prepare their own roots/DOM before committing them. */
export function createRenderTransaction(fn: Effect): () => void {
  return createManagedEffect(fn, undefined, true, noopCleanup)
}
