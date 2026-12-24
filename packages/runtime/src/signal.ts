import { isDev } from './environment'
import { isAsyncPending, type AsyncSnapshot } from './async-state'
import {
  cleanupIndex,
  unregisterCleanup,
  trimCleanups,
  disposeRegistration,
  EVENT_CLEANUPS,
} from './cleanup-list'
import {
  beginFlushGuard,
  beforeEffectRunGuard,
  endFlushGuard,
  type EffectRunCounter,
} from './cycle-guard'
import { getSafeDevtoolsHook as getDevtoolsHook } from './devtools'
import { __fictGetCurrentComponentId } from './hooks'
import { firstNeighbors, initialLink } from './initial-link'
import {
  currentRoot,
  registerManagedEffectCleanup,
  registerRootCleanup,
  withRootContext,
  type EffectCleanupScope,
  type RootContext,
} from './lifecycle'
import { runOutsideComponentRender } from './render-phase'
import { tryRollback } from './rollback'
import {
  captureTransitionContext,
  withTransitionContext,
  type TransitionScope,
  type TransitionContext,
} from './transition-scope'

// ============================================================================
// Type Definitions
// ============================================================================

/**
 * Reactive node that can be either a signal, computed, effect, or effect scope
 */
export type ReactiveNode =
  | SignalNode<unknown>
  | ComputedNode<unknown>
  | EffectNode
  | EffectScopeNode
  | SubscriberNode

/**
 * Link between a dependency and a subscriber in the reactive graph
 */
export interface Link {
  /** Version/cycle when this link was created */
  version: number
  /** The dependency being tracked */
  dep: ReactiveNode
  /** The subscriber tracking this dependency */
  sub: ReactiveNode
  /** Previous dependency link in the subscriber's dependency list */
  prevDep: Link | undefined
  /** Next dependency link in the subscriber's dependency list */
  nextDep: Link | undefined
  /** Previous subscriber. On the head this points to the tail, or itself for a singleton. */
  prevSub: Link | undefined
  /** Next subscriber link in the dependency's subscriber list */
  nextSub: Link | undefined
}

/**
 * Stack frame for traversing the reactive graph
 */
export interface StackFrame {
  /** The link value at this stack level */
  value: Link | undefined
  /** Previous stack frame */
  prev: StackFrame | undefined
}

/**
 * Base interface for all reactive nodes
 */
export interface BaseNode extends TransitionNode {
  /** First subscriber link */
  subs: Link | undefined
  /** Reactive flags (Mutable, Watching, Running, etc.) */
  flags: number
  /** Reads which must be current before an async-dependent effect commits. */
  asyncReads?: Set<() => unknown>
  asyncFailure?: { error: unknown } | undefined
  asyncSuspension?: AsyncSuspension | undefined
}

interface TransitionNode {
  /** Allocated only for causally tracked transition writes/work. */
  transitionWrite?: TransitionWrite | undefined
  transitionWork?: TransitionWork | undefined
}

// A lazy memo can skip a recomputation and keep its cause until a later read.
// Never make that cause a strong reference back to the input and its value.
class TransitionWrite {
  context: TransitionContext
  constructor(context: TransitionContext) {
    this.context = context
  }
  clear(): void {
    this.context = undefined
  }
}

interface TransitionWork {
  run: typeof runTransitionWork
  causes: Set<TransitionWrite>
  pruneAt: number
  releases: Map<TransitionScope, () => void>
}

interface AsyncSuspension {
  token: unknown
  consumer: BaseNode | undefined
  settled: (() => void) | undefined
  release: () => void
}

/**
 * Options for creating a signal
 */
export interface SignalOptions<T> {
  /** Custom equality check */
  equals?: false | ((prev: T, next: T) => boolean)
  /** Debug name */
  name?: string
  /** Source location */
  devToolsSource?: string
}

/**
 * Options for creating a memo
 */
export interface MemoOptions<T> {
  /** Custom equality check */
  equals?: false | ((prev: T, next: T) => boolean)
  /** Debug name */
  name?: string
  /** Source location */
  devToolsSource?: string
  /** Internal memo created by compiler runtime plumbing (hidden from DevTools) */
  internal?: boolean
}

/**
 * Options for creating an effect
 */
export interface EffectOptions {
  /** Debug name */
  name?: string
  /** Source location */
  devToolsSource?: string
}

/** A value that a change has replaced. Cleanups may still read it. */
interface CleanupSnapshot<T> {
  prevValue?: T | undefined
  /** Cycle in which the value was replaced */
  prevCycle?: number | undefined
}

/** The value from before the flush. Most flushes replace a value only once. */
interface CleanupSnapshots<T> extends CleanupSnapshot<T> {
  /** Values that were replaced after effects had run in the same flush */
  later?: CleanupSnapshot<T>[] | undefined
}

/**
 * Signal node - mutable reactive value
 */
export interface SignalNode<T = unknown> extends BaseNode, CleanupSnapshots<T> {
  /** Current committed value */
  currentValue: T
  /** Pending value to be committed */
  pendingValue: T
  /** Signals don't have dependencies */
  deps?: undefined
  depsTail?: undefined
  getter?: undefined
  /** DevTools ID */
  __id?: number | undefined
  /** Equality check */
  equals?: false | ((prev: T, next: T) => boolean)
  /** Debug name */
  name?: string
  /** Source location */
  devToolsSource?: string
}

/**
 * Computed node - derived reactive value
 */
export interface ComputedNode<T = unknown> extends BaseNode, CleanupSnapshots<T> {
  /** Current computed value */
  value: T
  /** First dependency link */
  deps: Link | undefined
  /** Last dependency link */
  depsTail: Link | undefined
  /** Getter function to compute the value */
  getter: (oldValue: T | undefined) => T
  /** Root context captured when the computed was created */
  root?: RootContext | undefined
  /** Whether the getter has completed successfully at least once */
  hasValue?: boolean
  /** Whether the owning root permanently disposed this computed */
  disposed?: boolean
  /** DevTools ID */
  __id?: number | undefined
  /** Equality check */
  equals?: false | ((prev: T, next: T) => boolean) | undefined
  /** Debug name */
  name?: string
  /** Source location */
  devToolsSource?: string
  /** Hide this computed from DevTools (used by compiler-internal memos) */
  devToolsInternal?: boolean
  /** Boxed error from the last failed update; reads rethrow until deps change */
  thrownError?: { error: unknown; async?: boolean; rejection?: boolean } | undefined
  /** Stable reader used by a parent's readiness preparation. */
  asyncReader?: () => unknown
  /** Owned async computations retain inputs while suspended consumers retry. */
  retainDependencies?: boolean
  /** Queue an activated async producer when its inputs may have changed. */
  onInvalidate?: (() => void) | undefined
}

interface EffectRegistration extends EffectNode {
  [disposeRegistration](): void
}

/**
 * Effect node - side effect that runs when dependencies change
 */
export interface EffectNode extends BaseNode, EffectRunCounter {
  /** Storage offered by a new binding for its first subscription. */
  readonly [initialLink]?: Link | undefined
  /** Effect function to execute */
  fn: (value?: unknown) => void
  /** Optional pure preparation which precedes cleanup and DOM/effect commit. */
  prepare?: (() => unknown) | undefined
  /** First dependency link */
  deps: Link | undefined
  /** Last dependency link */
  depsTail: Link | undefined
  /** Optional cleanup runner to be called before checkDirty */
  runCleanup?: (() => void) | undefined
  /** Final cleanup when ownership links dispose this effect */
  onDispose?: (() => void) | EffectRegistration | undefined
  /** Root context captured when the effect was created */
  root?: RootContext | undefined
  /** Debug name */
  name?: string
  /** Source location */
  devToolsSource?: string
  /** Devtools ID */
  __id?: number | undefined
  /** Queue priority for a pending scheduler entry */
  queuedPriority?: 1 | 2 | undefined
  /** Within a priority, work of a lower rank runs first. DOM bindings have rank 0. */
  rank?: number
  /** Only selector effects can be pulled synchronously by cached readers. */
  selectorCheck?: (node: ReactiveNode) => void
  /** Whether the effect has been permanently detached */
  disposed?: boolean
}

/**
 * Effect scope node - manages multiple effects
 */
export interface EffectScopeNode extends BaseNode {
  /** First dependency link */
  deps: Link | undefined
  /** Last dependency link */
  depsTail: Link | undefined
}

/**
 * Subscriber node used in trigger
 */
export interface SubscriberNode extends TransitionNode {
  /** First dependency link */
  deps: Link | undefined
  /** Last dependency link */
  depsTail: Link | undefined
  /** Reactive flags */
  flags: number
  subs?: undefined
}

/**
 * Signal accessor - function to get/set signal value
 */
export interface SignalAccessor<T> {
  (value: T): void
  // TypeScript infers from the last overload, so `createSelector(count)` and
  // other parameters of type `() => T` need the getter here.
  (): T
}

/**
 * Computed accessor - function to get computed value
 */
export type ComputedAccessor<T> = () => T

/**
 * Effect disposer - function to dispose an effect
 */
export type EffectDisposer = () => void

/**
 * Effect scope disposer - function to dispose an effect scope
 */
export type EffectScopeDisposer = () => void

/**
 * Options for creating a custom reactive system
 */
export interface ReactiveSystemOptions {
  /** Update function for reactive nodes */
  update: (node: ReactiveNode) => boolean
  /** Notify function when a subscriber needs to be notified */
  notify: (sub: ReactiveNode) => void
  /** Callback when a dependency becomes unwatched */
  unwatched: (dep: ReactiveNode) => void
}

/**
 * Custom reactive system methods
 */
export interface ReactiveSystem {
  /** Link a dependency to a subscriber */
  link: typeof link
  /** Unlink a dependency from a subscriber */
  unlink: (lnk: Link, sub?: ReactiveNode) => Link | undefined
  /** Propagate changes through the reactive graph */
  propagate: (firstLink: Link) => void
  /** Check if a node is dirty */
  checkDirty: (firstLink: Link, sub: ReactiveNode) => boolean
  /** Shallow propagate changes */
  shallowPropagate: (firstLink: Link) => void
}

// ============================================================================
// Flags
// ============================================================================
// Keep these local so the runtime build can inline the bit masks. The
// public flag table below still exposes ordinary numbers.
enum Flags {
  Mutable = 1,
  Watching = 2,
  Running = 4,
  Recursed = 8,
  Dirty = 16,
  Pending = 32,
  MutableDirty = Mutable | Dirty,
  MutablePending = Mutable | Pending,
  MutableRunning = Mutable | Running,
  WatchingRunning = Watching | Running,
  SelfNotified = Recursed | Pending,
}

// Global state
let cycle = 0
// The first cycle after the last effect observation. A write to a dependency
// of the running effect also ends an observation, before the body returns.
let runCycle = 0
// A self-notified initial effect joins the queue only after its body returns.
// A nested effect can write the dependency on its parent's behalf.
let initialDepth = 0
let pendingSelfWrite = false
// The last cycle of the previous flush. Snapshots up to it are out of date.
let settledCycle = 0
// These live bindings are read-only to lifecycle and DOM code. Keep writes
// here so nested batches and cleanup scopes always restore the current state.
export let batchDepth = 0
export let activeSub: ReactiveNode | undefined
let flushScheduled = false
enum FlushState {
  Idle,
  Running,
  Interrupted,
}
let flushState = FlushState.Idle
/**
 * What a cleanup reads as its effect saw it. Undefined means current values.
 * The version of a dependency tells whether the effect ran before or after a
 * change of the same flush.
 */
interface CleanupView {
  effect?: EffectNode
  /** Other values come from before the flush. Otherwise they are current. */
  all?: boolean
}
const beforeFlush: CleanupView = { all: true }
export let cleanupView: CleanupView | undefined
// Installed only while selector work is queued. Regular updates have no
// dependency walk or validation set, and standalone memos can omit the walk.
let checkSelectors: ((node: ReactiveNode) => void) | undefined
let pendingSelectors = 0
let checkedSelectors: WeakSet<ReactiveNode> | undefined
// Dual-priority queue for scheduler
// Keep storage for common batches. Larger queues can otherwise retain
// their peak allocation for the lifetime of this module, even when empty.
const MAX_REUSABLE_QUEUE_LENGTH = 1024
const highPriorityQueue: EffectNode[] = []
// A priority scope can be entered during an ongoing flush. Publish its
// queue on first entry so urgent work can also preempt that first batch.
// Check for this state before inspecting priorities or walking pending
// subscribers. Bundlers can drop the low-priority paths when no transition
// entry point is reachable. Once allocated, the queue is never replaced.
let transitions: { queue: EffectNode[]; active: boolean } | undefined
const cleanupSnapshotNodes: (SignalNode | ComputedNode)[] = []
let unobservedSignal: SignalNode | undefined
let otherUnobservedSignals: Set<SignalNode> | undefined
enum Priority {
  Low = 1,
  High = 2,
}
const enqueueMicrotask =
  typeof queueMicrotask === 'function'
    ? queueMicrotask
    : (fn: () => void) => {
        Promise.resolve().then(fn)
      }
// Props and bindings have already narrowed their input to a function.
// Share the cross-runtime markers so these paths can read them directly.
export const SIGNAL_MARKER = /* @__PURE__ */ Symbol.for('fict:signal')
export const COMPUTED_MARKER = /* @__PURE__ */ Symbol.for('fict:computed')
export const EFFECT_MARKER = /* @__PURE__ */ Symbol.for('fict:effect')
export const EFFECT_SCOPE_MARKER = /* @__PURE__ */ Symbol.for('fict:effectScope')

export interface ReactiveMarkers {
  [SIGNAL_MARKER]?: unknown
  [COMPUTED_MARKER]?: unknown
  [EFFECT_MARKER]?: unknown
  [EFFECT_SCOPE_MARKER]?: unknown
}

export const ReactiveFlags = {
  None: 0,
  Mutable: Flags.Mutable as number,
  Watching: Flags.Watching as number,
  RecursedCheck: Flags.Running as number,
  Recursed: Flags.Recursed as number,
  Dirty: Flags.Dirty as number,
  Pending: Flags.Pending as number,
}
// ============================================================================
// createReactiveSystem - Support for custom systems
// ============================================================================
/**
 * Create a custom reactive system with custom update, notify, and unwatched handlers
 * @param options - Reactive system options
 * @returns Custom reactive system methods
 */
export function createReactiveSystem({
  update,
  notify: notifyFn,
  unwatched: unwatchedFn,
}: ReactiveSystemOptions): ReactiveSystem {
  function customPropagate(firstLink: Link): void {
    let link = firstLink
    let next = link.nextSub
    let stack: StackFrame | undefined

    for (;;) {
      const sub = link.sub
      let flags = sub.flags

      if (!(flags & 60)) {
        sub.flags = flags | Flags.Pending
      } else if (!(flags & 12)) {
        flags = 0
      } else if (!(flags & Flags.Running)) {
        sub.flags = (flags & ~Flags.Recursed) | Flags.Pending
      } else if (!(flags & 48)) {
        let vlink = sub.depsTail
        let valid = false
        while (vlink !== undefined) {
          if (vlink === link) {
            valid = true
            break
          }
          vlink = vlink.prevDep
        }
        if (valid) {
          sub.flags = flags | 40
          flags &= Flags.Mutable
        } else {
          flags = 0
        }
      } else {
        flags = 0
      }

      if (flags & Flags.Watching) notifyFn(sub)

      if (flags & Flags.Mutable) {
        const subSubs = sub.subs
        if (subSubs !== undefined) {
          const nextSub = subSubs.nextSub
          if (nextSub !== undefined) {
            if (next !== undefined) stack = { value: next, prev: stack }
            next = nextSub
          }
          link = subSubs
          continue
        }
      }

      if (next === undefined) {
        if (!stack) break
        next = stack.value!
        stack = stack.prev
      }
      link = next
      next = link.nextSub
    }
  }
  function customCheckDirty(firstLink: Link, sub: ReactiveNode): boolean {
    let link = firstLink
    let stack: StackFrame | undefined
    let checkDepth = 0
    let dirty = false

    top: for (;;) {
      const dep = link.dep
      const depFlags = dep.flags

      if (sub.flags & Flags.Dirty) {
        dirty = true
      } else if ((depFlags & Flags.MutableDirty) === Flags.MutableDirty) {
        if (update(dep)) {
          const subs = dep.subs
          if (subs && (subs !== link || subs.nextSub)) {
            customShallowPropagate(subs)
          }
          dirty = true
        }
      } else if ((depFlags & Flags.MutablePending) === Flags.MutablePending) {
        if (!dep.deps) {
          const nextDep = link.nextDep
          if (nextDep !== undefined) {
            link = nextDep
            continue
          }
        } else {
          // Keep the continuation even if the sole reader is replaced.
          if (link.prevSub !== link || link.nextDep) {
            stack = { value: link, prev: stack }
          }
          link = dep.deps
          sub = dep
          ++checkDepth
          continue
        }
      }

      if (!dirty) {
        const nextDep = link.nextDep
        if (nextDep !== undefined) {
          link = nextDep
          continue
        }
      }

      while (checkDepth-- > 0) {
        const firstSub = sub.subs
        if (!firstSub) return true
        // A getter can add or remove a subscriber during validation.
        // Take the saved path only at the node where it was recorded.
        if (stack?.value?.dep === sub) {
          link = stack.value
          stack = stack.prev
        } else link = firstSub

        if (dirty) {
          if (update(sub)) {
            const current = sub.subs
            if (current && (current !== link || current.nextSub)) customShallowPropagate(current)
            sub = link.sub
            continue
          }
          dirty = false
        } else {
          sub.flags &= ~Flags.Pending
        }

        sub = link.sub
        const nextDep = link.nextDep
        if (nextDep !== undefined) {
          link = nextDep
          continue top
        }
      }

      return dirty
    }
  }
  function customShallowPropagate(firstLink: Link): void {
    let link: Link | undefined = firstLink
    do {
      const sub = link.sub
      const flags = sub.flags
      if ((flags & 48) === Flags.Pending) {
        sub.flags = flags | Flags.Dirty
        if ((flags & 6) === Flags.Watching) notifyFn(sub)
      }
      link = link.nextSub
    } while (link !== undefined)
  }
  function customUnlink(lnk: Link, sub: ReactiveNode = lnk.sub): Link | undefined {
    return detachLink(lnk, sub, unwatchedFn)
  }
  return {
    link,
    unlink: customUnlink,
    propagate: customPropagate,
    checkDirty: customCheckDirty,
    shallowPropagate: customShallowPropagate,
  }
}
// ============================================================================
// Core functions
// ============================================================================
function createFirstLink(version: number, dep: ReactiveNode, sub: ReactiveNode): Link {
  const slot = (sub as EffectNode)[initialLink]
  if (slot) {
    slot.version = version
    slot.dep = dep
    return slot
  }
  const link: Link = Object.create(firstNeighbors)
  link.version = version
  link.dep = dep
  link.sub = sub
  link.prevSub = undefined
  return link
}

function track(dep: ReactiveNode, sub: ReactiveNode): void {
  const version = cycle
  // A writer that reads again observes its latest value. Give any following
  // commit a later cycle, without changing what other subscribers have seen.
  if (sub.flags & Flags.Recursed) runCycle = ++cycle
  link(dep, sub, version)
}

/**
 * Create a link between a dependency and a subscriber
 * @param dep - The dependency node
 * @param sub - The subscriber node
 * @param version - The cycle version
 * @param ownership - Attach a new effect or scope to its parent
 */
function link(dep: ReactiveNode, sub: ReactiveNode, version: number, ownership = false): void {
  const prevDep = sub.depsTail
  if (prevDep !== undefined && prevDep.dep === dep) {
    prevDep.version = version
    return
  }

  const nextDep = prevDep !== undefined ? prevDep.nextDep : sub.deps
  if (nextDep !== undefined && nextDep.dep === dep) {
    nextDep.version = version
    sub.depsTail = nextDep
    return
  }

  // The first subscriber stores the tail in its otherwise unused previous
  // link. Forward traversal still ends at undefined, including for one reader.
  const prevSub = dep.subs?.prevSub
  if (prevSub !== undefined && prevSub.version === version && prevSub.sub === sub) return

  // A parent commonly acquires more children during the same render.
  // Reserve the sibling links up front so the first child keeps the same
  // layout as later children when a one-shot binding is removed.
  const newLink: Link =
    !ownership && prevDep === undefined && nextDep === undefined && prevSub === undefined
      ? createFirstLink(version, dep, sub)
      : { version, dep, sub, prevDep, nextDep, prevSub, nextSub: undefined }
  sub.depsTail = newLink

  if (nextDep !== undefined) nextDep.prevDep = newLink
  if (prevDep !== undefined) prevDep.nextDep = newLink
  else sub.deps = newLink
  if (prevSub !== undefined) prevSub.nextSub = newLink
  else dep.subs = newLink
  dep.subs!.prevSub = newLink

  // Track dependency for devtools
  if (isDev) trackDependencyDevtools(dep, sub)
}
/**
 * Remove a link between a dependency and a subscriber
 * @param lnk - The link to remove
 * @param sub - The subscriber node (defaults to lnk.sub)
 * @returns The next dependency link
 */
function unlink(lnk: Link, sub: ReactiveNode = lnk.sub): Link | undefined {
  return detachLink(lnk, sub, unwatched)
}

function detachLink(
  lnk: Link,
  sub: ReactiveNode,
  onUnwatched: ReactiveSystemOptions['unwatched'],
): Link | undefined {
  const dep = lnk.dep
  const prevDep = lnk.prevDep
  const nextDep = lnk.nextDep
  const nextSub = lnk.nextSub
  const prevSub = lnk.prevSub

  if (nextDep !== undefined) nextDep.prevDep = prevDep
  // During tracking this is the last dependency read, which can precede
  // unvisited links from the previous run. Only its own removal moves it.
  if (sub.depsTail === lnk) sub.depsTail = prevDep
  if (prevDep !== undefined) prevDep.nextDep = nextDep
  else sub.deps = nextDep

  if (dep.subs === lnk) dep.subs = nextSub
  else prevSub!.nextSub = nextSub

  // Removing the tail moves the head's backward link to the new tail.
  const successor = nextSub ?? dep.subs
  if (successor !== undefined) successor.prevSub = prevSub
  // A binding can outlive its first dependency. Sever both axes before
  // a cleanup can reenter. Its version stays consumed so the detached edge
  // can never become a different subscription mid-traversal.
  if (lnk === (sub as EffectNode & Link)) {
    lnk.dep = sub
    if (prevDep) lnk.prevDep = undefined
    if (nextDep) lnk.nextDep = undefined
    if (nextSub) lnk.nextSub = undefined
    lnk.prevSub = undefined
  }
  if (!successor) onUnwatched(dep)
  // Custom systems own their graph notifications. The built-in graph
  // reports the original edge, including when its node was also its link.
  if (isDev && onUnwatched === unwatched) untrackDependencyDevtools(dep, sub)

  return nextDep
}
// Only computed nodes subscribe to other dependencies while also acting
// as a mutable source. Keep traversal of nested dependencies out of
// signal-only bundles. Publish both before the first observer can run.
let memoGraph: { update: typeof updateDependency; check: typeof checkDirtyGraph } | undefined

/**
 * Handle when a dependency becomes unwatched
 * @param dep - The dependency node
 */
function unwatched(dep: ReactiveNode): void {
  if (memoGraph && 'getter' in dep && dep.getter !== undefined && dep.disposed === true) {
    return
  }
  if (!(dep.flags & Flags.Mutable)) {
    disposeNode(dep)
  } else if (memoGraph && 'getter' in dep && dep.getter !== undefined) {
    if (dep.retainDependencies) return
    transitionTracking?.release(dep)
    dep.depsTail = undefined
    dep.flags = Flags.MutableDirty
    purgeDeps(dep)
  } else {
    // A late unsubscribe can only release the same observer.
    if (isKeyedSignal(dep) && dep.keyMap.remove(dep)) return
    if (dep.flags & Flags.Dirty && 'currentValue' in dep) settleUnobservedSignal(dep)
  }
}
/**
 * Propagate changes through the reactive graph
 * @param firstLink - The first link to propagate from
 */
function propagate(firstLink: Link): void {
  // One idle watcher needs no graph walk or transition promotion.
  const sub = firstLink.sub
  if (!firstLink.nextSub && sub.flags === Flags.Watching) {
    sub.flags = Flags.Watching | Flags.Pending
    notify(sub)
    return
  }
  propagateGraph(firstLink)
}

function propagateGraph(firstLink: Link): void {
  let link = firstLink
  let next = link.nextSub
  let stack: StackFrame | undefined
  let promoted: Set<ReactiveNode> | undefined

  for (;;) {
    const sub = link.sub
    let flags = sub.flags
    if (transitions && flags & Flags.Pending && transitions.queue.length && !transitions.active) {
      promoted = promotePending(sub, promoted)
    }

    if (!(flags & 60)) {
      sub.flags = flags | Flags.Pending
    } else if (!(flags & 12)) {
      flags = 0
    } else if (!(flags & Flags.Running)) {
      sub.flags = (flags & ~Flags.Recursed) | Flags.Pending
    } else if (!(flags & 48)) {
      let vlink = sub.depsTail
      let valid = false
      while (vlink !== undefined) {
        if (vlink === link) {
          valid = true
          break
        }
        vlink = vlink.prevDep
      }
      if (valid) {
        sub.flags = flags | Flags.SelfNotified
        flags &= Flags.Mutable
        if (!flags) {
          // An untracked or nested read may commit this write immediately.
          runCycle = ++cycle
          if (initialDepth) pendingSelfWrite = true
        }
      } else {
        flags = 0
      }
    } else {
      flags = 0
    }

    if (flags & Flags.Watching) notify(sub)

    if (memoGraph && flags & Flags.Mutable) {
      ;(sub as ComputedNode).onInvalidate?.()
      const subSubs = sub.subs
      if (subSubs !== undefined) {
        const nextSub = subSubs.nextSub
        if (nextSub !== undefined) {
          if (next !== undefined) stack = { value: next, prev: stack }
          next = nextSub
        }
        link = subSubs
        continue
      }
    }

    if (next === undefined) {
      // A frame always has a real sibling to resume. Only a computed
      // subscriber can push one, so signal-only bundles omit the stack.
      if (!memoGraph) break
      if (!stack) break
      next = stack.value!
      stack = stack.prev
    }
    link = next
    next = link.nextSub
  }

  // Urgent writes stop at already pending memos. Follow only pending
  // subscribers, once per memo, without issuing another invalidation.
  if (transitions && promoted) {
    for (const memo of promoted) {
      for (let link = memo.subs; link; link = link.nextSub) {
        promotePending(link.sub, promoted)
      }
    }
  }
}

function promotePending(
  sub: ReactiveNode,
  pending: Set<ReactiveNode> | undefined,
): Set<ReactiveNode> | undefined {
  if ((sub as EffectNode).queuedPriority === Priority.Low) notify(sub)
  else if ((sub.flags & Flags.MutablePending) === Flags.MutablePending)
    (pending ??= new Set()).add(sub)
  return pending
}

// Low-priority scheduling alone never creates a causal scope. Install
// the graph observer only when a consumer asks for pending state. This
// keeps synchronous bundles independent of the traversal and its context.
let transitionTracking:
  | {
      record: typeof recordTransitionWrite
      release: typeof releaseTransitionWork
      run: typeof withNodeTransitions
    }
  | undefined
export function enableTransitionTracking(): void {
  transitionTracking ??= {
    record: recordTransitionWrite,
    release: releaseTransitionWork,
    run: withNodeTransitions,
  }
}

/**
 * Follow the affected graph even when ordinary dirty propagation stops at an
 * already-queued node. A write's identity lets a later urgent/transition write
 * supersede its cause without erasing concurrent writes to different inputs.
 * Ordinary updates never allocate this bookkeeping.
 */
function recordTransitionWrite(node: ReactiveNode, includeSelf = false): void {
  // New subscribers read the settled value. With no current consumer there
  // is nothing to schedule. A superseded capture must still be invalidated.
  const context = includeSelf || node.subs ? captureTransitionContext() : undefined
  const previous = node.transitionWrite
  if (!context && !previous) return
  previous?.clear()
  const write = (node.transitionWrite = context ? new TransitionWrite(context) : undefined)
  if (!write || !context) return
  const stack: ReactiveNode[] = []
  const visited = new Set<ReactiveNode>()
  if (includeSelf) stack.push(node)
  else for (let link = node.subs; link; link = link.nextSub) stack.push(link.sub)
  while (stack.length) {
    const sub = stack.pop()!
    if (visited.has(sub) || ('disposed' in sub && sub.disposed)) continue
    // Only computations can consume transition work. Ownership scopes do
    // not rerun and must never keep pending work alive on their parents.
    if (!('getter' in sub || 'fn' in sub)) continue
    visited.add(sub)
    const work = (sub.transitionWork ??= {
      causes: new Set(),
      pruneAt: 8,
      releases: new Map(),
      run: runTransitionWork,
    })
    // Fan-in can reach thousands of writes before the first flush. Remove
    // known replacements in constant time and compact the rest at geometric
    // thresholds. Consumption always rechecks validity, even between sweeps.
    if (previous) work.causes.delete(previous)
    if (work.causes.size >= work.pruneAt) {
      causes: for (const old of work.causes) {
        if (old.context) for (const scope of old.context) if (scope.active) continue causes
        work.causes.delete(old)
      }
      work.pruneAt = Math.max(8, work.causes.size * 2)
    }
    work.causes.add(write)
    if (
      ('fn' in sub && typeof sub.fn === 'function') ||
      typeof (sub as ComputedNode).onInvalidate === 'function'
    ) {
      for (const scope of context) {
        if (!work.releases.has(scope)) work.releases.set(scope, scope.retain())
      }
    }
    // An effect's subscribers own its lifetime. Its output is observable
    // only through writes made by the effect under withNodeTransitions.
    if ('getter' in sub) {
      for (let link = sub.subs; link; link = link.nextSub) stack.push(link.sub)
    }
  }
}

function releaseTransitionWork(node: ReactiveNode): void {
  const work = node.transitionWork
  if (!work) return
  node.transitionWork = undefined
  for (const release of work.releases.values()) release()
}

function withNodeTransitions<T>(node: ReactiveNode, fn: () => T): T {
  const work = node.transitionWork
  if (!work) return fn()
  node.transitionWork = undefined
  return work.run(fn)
}

function runTransitionWork<T>(this: TransitionWork, fn: () => T): T {
  const context = new Set<TransitionScope>()
  for (const cause of this.causes) {
    if (cause.context) for (const scope of cause.context) if (scope.active) context.add(scope)
  }
  try {
    return withTransitionContext(context.size ? context : undefined, fn)
  } finally {
    for (const release of this.releases.values()) release()
  }
}
/**
 * Check if a node is dirty by traversing its dependencies
 * @param firstLink - The first link to check
 * @param sub - The subscriber node
 * @returns True if the node is dirty
 */
function checkDirty(firstLink: Link, sub: ReactiveNode): boolean {
  let link: Link | undefined = firstLink
  do {
    if (sub.flags & Flags.Dirty) return true
    const dep = link.dep
    const flags = dep.flags
    if ((flags & Flags.MutableDirty) === Flags.MutableDirty) {
      if (refreshDirtyDependency(dep, link)) return true
    } else if (memoGraph && (flags & Flags.MutablePending) === Flags.MutablePending) {
      return memoGraph.check(link, sub)
    }
    // User equality may reenter. Read the next edge only after refreshing.
    link = link.nextDep
  } while (link)
  return false
}

function refreshDirtyDependency(dep: ReactiveNode, link: Link): boolean {
  // Before the first computed node, mutable dependencies can only be
  // signals. Keep the cached-failure path with the optional memo graph.
  const changed = memoGraph ? memoGraph.update(dep) : updateSignal(dep as SignalNode)
  if (!changed) return false
  const subs = dep.subs
  // Equality can detach this reader. Skip propagation only when the
  // reader we're already checking is still the sole subscriber.
  if (subs && (subs !== link || subs.nextSub)) shallowPropagate(subs)
  return true
}

function checkDirtyGraph(firstLink: Link, sub: ReactiveNode): boolean {
  let link = firstLink
  let stack: StackFrame | undefined
  let checkDepth = 0
  let dirty = false

  top: for (;;) {
    const dep = link.dep
    const depFlags = dep.flags

    if (sub.flags & Flags.Dirty) {
      dirty = true
    } else if ((depFlags & Flags.MutableDirty) === Flags.MutableDirty) {
      dirty = refreshDirtyDependency(dep, link)
    } else if ((depFlags & Flags.MutablePending) === Flags.MutablePending) {
      if (!dep.deps) {
        // No dependencies to check, skip this node
        const nextDep = link.nextDep
        if (nextDep !== undefined) {
          link = nextDep
          continue
        }
      } else {
        // Only unbranched chains can return through the sole reader.
        if (link.prevSub !== link || link.nextDep) {
          stack = { value: link, prev: stack }
        }
        link = dep.deps
        sub = dep
        ++checkDepth
        continue
      }
    }

    if (!dirty) {
      const nextDep = link.nextDep
      if (nextDep !== undefined) {
        link = nextDep
        continue
      }
    }

    while (checkDepth-- > 0) {
      const firstSub = sub.subs
      if (!firstSub) return true
      // A getter can add or remove a subscriber during validation.
      // Take the saved path only at the node where it was recorded.
      if (stack?.value?.dep === sub) {
        link = stack.value
        stack = stack.prev
      } else link = firstSub

      if (dirty) {
        const changed = updateDependency(sub)
        if (changed) {
          const current = sub.subs
          if (current && (current !== link || current.nextSub)) shallowPropagate(current)
          sub = link.sub
          continue
        }
        dirty = false
      } else {
        sub.flags &= ~Flags.Pending
        // No getter ran to consume its causes. Do not attach them to the
        // next independent write while the original transition is still open.
        transitionTracking?.release(sub)
      }

      sub = link.sub
      const nextDep = link.nextDep
      if (nextDep !== undefined) {
        link = nextDep
        continue top
      }
    }

    return dirty
  }
}
/** A failed dependency invalidates consumers without skipping their own bodies. */
function updateDependency(node: ReactiveNode): boolean {
  try {
    return 'getter' in node && node.getter !== undefined
      ? updateComputed(node as ComputedNode)
      : updateSignal(node as SignalNode)
  } catch (error) {
    // A computed node caches its own failure. Continue the iterative traversal
    // so each ancestor gets to handle that failure at its actual read, rather
    // than assigning the error to unexecuted bodies or recursively retrying a
    // whole dirty chain. Signal/comparator failures without a cached read still
    // propagate to the caller's dependency-check fallback.
    if ('thrownError' in node && node.thrownError !== undefined) return true
    throw error
  }
}

/** Shallow propagate changes without traversing deeply. */
function shallowPropagate(firstLink: Link): void {
  let link: Link | undefined = firstLink
  do {
    const sub = link.sub
    const flags = sub.flags
    if ((flags & 48) === Flags.Pending) {
      // Confirming a change on read must not turn transition work into
      // urgent work. Writes already handle promotion in propagate().
      sub.flags = flags | Flags.Dirty
      if ((flags & 6) === Flags.Watching) notify(sub)
    }
    link = link.nextSub
  } while (link !== undefined)
}
function valuesDiffer<T>(
  node: { equals?: false | ((prev: T, next: T) => boolean) | undefined },
  prev: T,
  next: T,
): boolean {
  if (node.equals === false) return true
  if (typeof node.equals === 'function') return !node.equals(prev, next)
  return prev !== next
}
/**
 * Notify an effect and add it to the queue
 * @param effect - The effect to notify
 */
function notify(effect: ReactiveNode): void {
  // Most notifications have no watching parent. Only nested effects need a
  // stack so their owner can dispose stale children before they run.
  const priority = transitions && transitions.active ? Priority.Low : Priority.High
  let children: EffectNode[] | undefined
  for (;;) {
    effect.flags &= ~Flags.Watching
    const parent = effect.subs?.sub
    // An already queued owner no longer has Watching set. An urgent child
    // must still promote that owner before it can run against stale state.
    if (
      !parent ||
      (!(parent.flags & Flags.Watching) &&
        (!transitions ||
          priority !== Priority.High ||
          (parent as EffectNode).queuedPriority !== Priority.Low))
    )
      break
    ;(children ??= []).push(effect as EffectNode)
    effect = parent
  }

  queueEffect(effect as EffectNode, priority)
  if (children) {
    for (let i = children.length - 1; i >= 0; i--) queueEffect(children[i]!, priority)
  }
}

function queueEffect(effect: EffectNode, priority: 1 | 2): void {
  // A promotion and its old low-priority slot represent the same work.
  if (effect.selectorCheck && effect.queuedPriority === undefined) {
    pendingSelectors++
    checkSelectors = effect.selectorCheck
    // A newly reached downstream selector cannot invalidate checks
    // made on its inputs. Revisit only when a checked source changes.
    if (checkedSelectors?.has(effect)) checkedSelectors = undefined
  }
  if (transitions && priority === Priority.Low) {
    if (effect.queuedPriority !== undefined) return
    effect.queuedPriority = Priority.Low
    transitions.queue.push(effect)
  } else {
    if (effect.queuedPriority === Priority.High) return
    effect.queuedPriority = Priority.High
    highPriorityQueue.push(effect)
  }
}

/**
 * Purge all dependencies from a subscriber
 * @param sub - The subscriber node
 */
function purgeDeps(sub: ReactiveNode): void {
  let error: unknown
  let didThrow = false
  for (;;) {
    // A child cleanup can dispose its siblings or reenter this scope. Follow
    // the live list so a stale link cannot detach a replacement subscriber.
    const tail = sub.depsTail
    const dep = tail !== undefined ? tail.nextDep : sub.deps
    if (dep === undefined) break
    try {
      detachLink(dep, sub, unwatched)
    } catch (err) {
      // Unlinking an owned effect can run user cleanup. Finish detaching its
      // siblings before reporting a failure from one child.
      if (!didThrow) {
        error = err
        didThrow = true
      }
    }
  }
  if (didThrow) throw error
}
/**
 * Dispose a reactive node
 * @param node - The node to dispose
 */
function disposeNode(node: ReactiveNode): void {
  const effect = 'fn' in node && typeof node.fn === 'function' ? (node as EffectNode) : undefined
  if (effect) {
    if (effect.disposed === true) return
    effect.disposed = true
  }

  node.depsTail = undefined
  transitionTracking?.release(node)
  if (transitionTracking && node.transitionWrite) {
    node.transitionWrite.clear()
    node.transitionWrite = undefined
  }
  if (asyncReadsUsed && 'asyncReads' in node) node.asyncReads?.clear()
  if (asyncReadsUsed && 'asyncFailure' in node) node.asyncFailure = undefined
  if (suspensionUsed && 'asyncSuspension' in node) node.asyncSuspension?.release()
  node.flags = 0
  let error: unknown
  let didThrow = false
  try {
    purgeDeps(node)
  } catch (err) {
    error = err
    didThrow = true
  }
  while (node.subs !== undefined) {
    const edge = node.subs
    detachLink(edge, edge.sub, unwatched)
  }

  if (isDev) {
    if ('fn' in node && typeof node.fn === 'function') {
      disposeEffectDevtools(node as EffectNode)
    } else if ('getter' in node && typeof node.getter === 'function') {
      disposeComputedDevtools(node as ComputedNode)
    } else if ('currentValue' in node) {
      disposeSignalDevtools(node as SignalNode)
    }
  }
  // A child cleanup may have stopped its owner. Inspect the live
  // registration once, after all the links have been detached.
  const finish = effect?.onDispose
  if (effect && finish) {
    try {
      if (typeof finish === 'function') {
        // A raw disposer or a pending queue entry can outlive the graph.
        // Drop its captures before invoking even a throwing finalizer.
        effect.onDispose = undefined
        effect.fn = disposedEffect
        effect.runCleanup = effect.root = undefined
        finish()
      } else finish[disposeRegistration]()
    } catch (err) {
      if (!didThrow) {
        error = err
        didThrow = true
      }
    }
  }
  if (didThrow) throw error
}

function disposeComputedPermanently<T>(node: ComputedNode<T>): void {
  if (node.disposed === true) return
  node.disposed = true
  node.root = undefined
  // Escaped readers keep the frozen value or failure, never user callbacks.
  node.getter = readDisposedComputed
  if (node.equals) node.equals = undefined
  disposeNode(node)
}

function recordCleanupSnapshot<T>(node: SignalNode<T> | ComputedNode<T>, value: T): void {
  if (!flushState && (node.subs === undefined || !hasQueuedEffects())) {
    // An imperative read with no pending effects needs no previous value.
    node.prevCycle = undefined
    if (node.later) node.later = undefined
    return
  }
  const { later } = node
  const last = later ? later[later.length - 1]! : node
  if (last.prevCycle! > settledCycle) {
    // Eager reads and successive writes between two runs share one snapshot.
    if (last.prevCycle! >= runCycle) return
    const snapshot = { prevValue: value, prevCycle: cycle }
    if (later) {
      later.push(snapshot)
      return
    }
    node.later = [snapshot]
  } else {
    node.prevValue = value
    node.prevCycle = cycle
    if (!needsRelease(value)) return
  }
  cleanupSnapshotNodes.push(node as SignalNode | ComputedNode)
}

/** Run the cleanups of an effect, or those of a root without one. */
export function withCleanupView<A, T>(
  effect: EffectNode | undefined,
  run: (list: A) => T,
  list: A,
): T {
  const previous = cleanupView
  if (!previous?.all) {
    // A flush can remove an effect before it has run for the change. State that
    // the effect does not depend on, like a flag or a counter, stays current.
    cleanupView =
      flushState && effect && effect.flags & (Flags.Dirty | Flags.Pending) ? { effect } : undefined
  } else if (effect && !effect.prepare) {
    // Preparation has already replaced the versions for render bindings.
    cleanupView = { effect, all: true }
  }
  try {
    return run(list)
  } finally {
    cleanupView = previous
  }
}

/**
 * A cleanup undoes what its effect has not seen, starting from the committed
 * value. Pending writes and updates of memos are not applied for this.
 */
function readInCleanup<T, N extends SignalNode<T> | ComputedNode<T>>(
  node: N,
  value: T,
  readCurrent: (this: N) => T,
): T {
  const view = cleanupView!
  // Walk the shorter list. Dependency order follows the latest reads, but
  // subscriber order can differ when a run reuses links from an earlier run.
  let link: Link | undefined
  let read = view.effect?.depsTail
  for (let edge = node.subs; read && edge; edge = edge.nextSub) {
    if (read.dep === node) {
      link = read
      break
    }
    if (edge.sub === view.effect && (!link || edge.version > link.version)) link = edge
    read = read.prevDep
  }
  if (!view.all && !(link && (!node.getter || node.hasValue))) {
    // An update of a memo is for all readers and must not mix in earlier values.
    cleanupView = undefined
    try {
      return readCurrent.call(node)
    } finally {
      cleanupView = view
    }
  }
  const seen = link && link.version > settledCycle ? link.version : settledCycle
  if (node.prevCycle! > seen) return node.prevValue as T
  const { later } = node
  if (later) {
    // Find the first change that the effect has not seen.
    let low = 0
    let high = later.length
    while (low < high) {
      const middle = (low + high) >> 1
      if (later[middle]!.prevCycle! > seen) high = middle
      else low = middle + 1
    }
    if (later[low]) return later[low]!.prevValue as T
  }
  return value
}

function readMemoInCleanup<T>(node: ComputedNode<T>): T {
  if (node.hasValue || node.disposed || !cleanupView!.all) {
    return readInCleanup<T, ComputedNode<T>>(node, node.value, computedOper)
  }
  // The cleanup is the first reader. Its reads link nothing, so the result is
  // only valid as the snapshot of this flush.
  if (!(node.prevCycle! > settledCycle)) {
    recordCleanupSnapshot(node, withRootContext(node.root, readComputed<T>, node, undefined))
  }
  return node.prevValue as T
}

// Objects, functions, strings, symbols, and bigints may retain significant memory.
function needsRelease(value: unknown): boolean {
  return value != null && typeof value !== 'number' && typeof value !== 'boolean'
}

// No future read is guaranteed once a signal loses its last subscriber. Keep
// custom equality lazy: comparing the committed and pending values is user code.
function settleUnobservedSignal(node: SignalNode): void {
  if (node.equals || !needsRelease(node.currentValue)) return
  if (!unobservedSignal) {
    unobservedSignal = node
    if (!batchDepth && !flushState && !flushScheduled) enqueueMicrotask(releaseIdleSignals)
  } else if (node !== unobservedSignal) {
    ;(otherUnobservedSignals ??= new Set()).add(node)
  }
}

function releaseIdleSignals(): void {
  // Another write in this turn may still have scheduled a cleanup.
  if (!batchDepth && !flushScheduled) releaseUnobservedSignals()
}

function releaseUnobservedSignals(): void {
  if (!unobservedSignal) return
  commitUnobservedSignal(unobservedSignal)
  unobservedSignal = undefined
  if (otherUnobservedSignals) {
    otherUnobservedSignals.forEach(commitUnobservedSignal)
    otherUnobservedSignals = undefined
  }
}

function commitUnobservedSignal(node: SignalNode): void {
  if (node.flags & Flags.Dirty && !node.subs && needsRelease(node.currentValue)) {
    node.currentValue = node.pendingValue
    node.flags = Flags.Mutable
  }
}

function releaseCleanupSnapshots(): void {
  releaseUnobservedSignals()
  const large = cleanupSnapshotNodes.length > MAX_REUSABLE_QUEUE_LENGTH
  while (cleanupSnapshotNodes.length) {
    const node = cleanupSnapshotNodes.pop()!
    node.prevValue = undefined
    node.prevCycle = undefined
    if (node.later) node.later = undefined
  }
  // Explicit truncation lets the engine release the old backing array.
  if (large) cleanupSnapshotNodes.length = 0
}
/**
 * Update a signal node
 * @param s - The signal node
 * @returns True if the value changed
 */
function updateSignal(s: SignalNode): boolean {
  s.flags = Flags.Mutable
  const current = s.currentValue
  const pending = s.pendingValue
  if (valuesDiffer(s, current, pending)) {
    recordCleanupSnapshot(s, current)
    s.currentValue = pending
    return true
  }
  return false
}
function memoFailure<T>(node: ComputedNode<T>, error: unknown) {
  return (asyncReadsUsed && node.asyncReads?.size) || isAsyncPending(error)
    ? { error, async: true, rejection: isAsyncRejection(error, node) }
    : { error }
}

function readComputed<T>(node: ComputedNode<T>, previous: T | undefined): T {
  return node.getter(previous)
}

/**
 * Update a computed node
 * @param c - The computed node
 * @returns True if the value changed
 */
function updateComputed<T>(c: ComputedNode<T>): boolean {
  ++cycle
  const oldValue = c.value
  // The getter can dispose this node before the in-flight comparison.
  const equals = c.equals
  const wasBlocked = c.thrownError !== undefined
  c.depsTail = undefined
  if (asyncReadsUsed) resetAsyncReads(c)
  c.flags = Flags.MutableRunning
  const prevSub = activeSub
  activeSub = c

  try {
    const newValue =
      transitionTracking && c.transitionWork
        ? transitionTracking.run(c, () => withRootContext(c.root, readComputed<T>, c, oldValue))
        : withRootContext(c.root, readComputed<T>, c, oldValue)
    activeSub = prevSub
    c.flags &= ~Flags.Running
    if (isComputedDisposed(c)) c.depsTail = undefined
    purgeDeps(c)
    c.thrownError = undefined
    // A suspended first read has no previous T, even when undefined is a
    // valid result. Only compare values after the first successful commit.
    if (
      !c.hasValue ||
      (c.disposed && equals
        ? !Reflect.apply(equals, c, [oldValue, newValue])
        : valuesDiffer(c, oldValue, newValue))
    ) {
      if (c.hasValue) recordCleanupSnapshot(c, oldValue)
      c.value = newValue
      c.hasValue = true
      if (isDev) updateComputedDevtools(c, newValue)
      return true
    }
    // Readiness is observable even when the last successful value is equal.
    // Consumers that suspended before their other reads must resume and re-subscribe.
    return wasBlocked
  } catch (e) {
    activeSub = prevSub
    c.flags &= ~Flags.Running
    if (isComputedDisposed(c)) c.depsTail = undefined
    // Keep dependency graph consistent even when getter throws.
    // Without this, stale old deps can remain subscribed.
    purgeDeps(c)
    // Cache the error so reads keep rethrowing instead of serving the stale
    // pre-throw value; the next dependency change marks Dirty and retries.
    c.thrownError = memoFailure(c, e)
    throw e
  }
}
/**
 * Re-queue an effect that wrote one of its own dependencies while running.
 * propagate() marks such effects Recursed|Pending without notifying; without
 * a follow-up run the self-write would be silently dropped and the effect
 * would diverge from committed state. The cycle guard still bounds runaway
 * self-write loops.
 *
 * A read before the run ends commits the write, so the source is clean then.
 * Only the dirty flag that the run got from that read still tells of it.
 */
function requeueSelfNotifiedEffect(e: EffectNode, flags: number): void {
  e.flags = flags & (Flags.Dirty | Flags.Pending)
  queueEffect(e, transitions && transitions.active ? Priority.Low : Priority.High)
  scheduleFlush()
}

/**
 * Run an effect
 * @param e - The effect node
 */
function runEffect(e: EffectNode): void {
  if (transitionTracking && e.transitionWork)
    transitionTracking.run(e, () => withRootContext(e.root, runEffectInRoot, e))
  else withRootContext(e.root, runEffectInRoot, e)
}

// A binding may legitimately prepare any user value, including undefined.
// Only this internal sentinel suppresses a commit after a handled failure.
export const skipCommit = /* @__PURE__ */ Symbol()

function runEffectInRoot(e: EffectNode): void {
  const flags = e.flags
  if (e.disposed) return
  if (suspensionUsed && !e.prepare) e.asyncSuspension?.release()
  let dirty = (flags & Flags.Dirty) !== 0
  if (!dirty && flags & Flags.Pending && e.deps) {
    // A later memo can pull a selector that changes an earlier sibling.
    // Settle those sources before the one-way dependency check begins.
    if (checkSelectors) {
      try {
        checkSelectors(e)
      } catch (error) {
        if (!e.disposed) e.flags = Flags.Watching
        throw error
      }
      if (e.disposed) return
    }
    try {
      dirty = checkDirty(e.deps, e)
    } catch {
      // Let the consumer's current branch handle cached errors and pending reads.
      dirty = true
    }
    if (e.disposed) return
  }
  if (!dirty) {
    e.flags = Flags.Watching
    return
  }

  // Both direct writes and changed memos prepare before replacing committed work.
  // Keep the value local across cleanup. A failed cleanup must not keep
  // the uncommitted value alive on the still-subscribed node.
  const prepare = e.prepare
  const value = prepare ? prepareEffect(e) : undefined
  if (value === skipCommit) return
  if (e.runCleanup) {
    if (isDev) effectCleanupDevtools(e)
    cleanupView = beforeFlush
    try {
      e.runCleanup()
    } catch (err) {
      // Keep the subscription live so a later write can retry the effect.
      if (!e.disposed) e.flags = Flags.Watching
      throw err
    } finally {
      cleanupView = undefined
    }
  }
  if (e.disposed) return
  if (!prepare) {
    ++cycle
    e.depsTail = undefined
    if (asyncReadsUsed) resetAsyncReads(e)
  }
  e.flags = Flags.WatchingRunning
  const prevSub = activeSub
  activeSub = e
  try {
    if (prepare) e.fn(value)
    else e.fn()
    activeSub = prevSub
    const ranFlags = e.flags
    if (e.disposed) {
      e.depsTail = undefined
      purgeDeps(e)
      return
    }
    e.flags = Flags.Watching
    purgeDeps(e)
    if ((ranFlags & Flags.SelfNotified) === Flags.SelfNotified) {
      requeueSelfNotifiedEffect(e, ranFlags)
    }
  } catch (err) {
    activeSub = prevSub
    if (e.disposed) e.depsTail = undefined
    else e.flags = Flags.Watching
    purgeDeps(e)
    throw err
  }
}

function prepareEffect(e: EffectNode): unknown {
  ++cycle
  e.depsTail = undefined
  if (asyncReadsUsed) resetAsyncReads(e)
  e.flags = Flags.WatchingRunning
  const previous = activeSub
  activeSub = e
  let value: unknown = skipCommit
  try {
    value = e.prepare!()
    if (suspensionUsed && value !== skipCommit) e.asyncSuspension?.release()
    return e.disposed ? (value = skipCommit) : value
  } finally {
    activeSub = previous
    if (e.disposed) e.depsTail = undefined
    else e.flags = Flags.Watching
    // A view reads its sources in the commit. It keeps the old ones until then, so that a memo
    // which only this view reads does not lose its value.
    if (e.depsTail || value === skipCommit) purgeDeps(e)
  }
}
function hasQueuedEffects() {
  return pendingSelfWrite || highPriorityQueue.length || transitions?.queue.length
}
/** Schedule a flush in a microtask to coalesce synchronous writes. */
export function scheduleFlush(): void {
  if (flushScheduled || batchDepth || !hasQueuedEffects()) return
  flushScheduled = true
  enqueueMicrotask(flush)
}
/**
 * Flush all queued effects with priority-based scheduling
 * High priority effects execute first; low priority can be interrupted
 */
function flush(): void {
  // A batch can finish while an effect is already being flushed. Let the
  // outer loop drain newly queued work so queue indices cannot invalidate one another.
  if (flushState === FlushState.Running || batchDepth) return
  // A nested batch cannot flush a writer that has not returned its cleanup.
  if (pendingSelfWrite) return scheduleFlush()
  startFlush()
  try {
    flushScheduled = false
    if (!hasQueuedEffects()) return

    if (isDev) flushStartDevtools()
    try {
      drainQueue(highPriorityQueue, Priority.High)
      if (transitions && transitions.queue.length) drainQueue(transitions.queue, Priority.Low)
    } finally {
      if (isDev) flushEndDevtools()
    }
  } finally {
    finishFlush()
  }
}

function startFlush(): void {
  beginFlushGuard()
  flushState = FlushState.Running
}

function finishFlush(): void {
  // A preemption, an effect or a diagnostic can interrupt the drain.
  // Unprocessed subscriptions still own their previous values until
  // they run again or are disposed, even between the two flushes.
  try {
    endFlushGuard()
  } finally {
    if (batchDepth || hasQueuedEffects()) {
      flushState = FlushState.Interrupted
      scheduleFlush()
    } else {
      flushState = FlushState.Idle
      settledCycle = cycle++
      releaseCleanupSnapshots()
    }
  }
}

function renderRoot(root: RootContext | undefined): RootContext | undefined {
  while (root?.parent) root = root.parent
  return root
}

/** Record the queue positions before any of the component's mount callbacks run. */
export function initialPostEffect(node: EffectNode, client: boolean): () => void {
  const high = highPriorityQueue.length
  const low = transitions?.queue.length ?? 0
  const settled = settledCycle
  return () => {
    if (node.disposed) return
    runInitialEffect(node)
    if (!client || node.disposed || !node.root) return
    // A callback can complete a batch, retiring the original queue positions.
    const reset = settled !== settledCycle
    commitMountBindings(node, reset ? 0 : high, reset ? 0 : low)
  }
}

// The surrounding drain still owns the queue. Pull only lower ranks of this
// tree, leaving its cursors intact just as for a synchronous selector read.
function commitMountBindings(node: EffectNode, high: number, low: number): void {
  if (!highPriorityQueue[high] && !transitions?.queue[low]) return
  const owner = renderRoot(node.root)
  let started = false
  try {
    for (;;) {
      const urgent = high < highPriorityQueue.length
      const effect = urgent ? highPriorityQueue[high++] : transitions?.queue[low++]
      if (!effect) break
      if (
        effect.queuedPriority !== (urgent ? Priority.High : Priority.Low) ||
        (effect.rank || 0) >= node.rank! ||
        effect.flags & Flags.Running ||
        renderRoot(effect.root) !== owner
      )
        continue
      if (flushState !== FlushState.Running) {
        startFlush()
        started = true
      }
      if (!checkCycleGuard(effect)) return
      runScheduledEffect(effect)
      runCycle = ++cycle
    }
  } finally {
    if (started) {
      // Many siblings can mount in one turn. Do not scan their consumed
      // entries at each mount. A nested pull leaves this to the outer drain.
      trimPulledBindings(highPriorityQueue)
      if (transitions) trimPulledBindings(transitions.queue)
      finishFlush()
    }
  }
}

function trimPulledBindings(queue: EffectNode[]): void {
  while (queue.length && !queue[queue.length - 1]!.queuedPriority) queue.pop()
}

function drainQueue(queue: EffectNode[], priority: 1 | 2): void {
  // Each rank walks the queue with its own index, so equal ranks keep their
  // order. Only a queue with post effects has more than one.
  const next = [0]
  let rank = 0
  try {
    for (;;) {
      if (transitions && priority === Priority.Low && highPriorityQueue.length > 0) return
      const effect = queue[next[rank]!]
      if (!effect) {
        if (++rank === next.length) break
        continue
      }
      const own = effect.rank || 0
      if (own !== rank || effect.queuedPriority !== priority) {
        while (own >= next.length) next.push(0)
        next[rank]!++
        continue
      }
      if (!checkCycleGuard(effect)) return
      next[rank]!++
      runScheduledEffect(effect)
      runCycle = ++cycle
      // Bindings for the state that it wrote run before the next callback.
      rank = 0
    }
    // Only a complete drain can release the whole queue. Early returns
    // and exceptions still need the unprocessed suffix below.
    if (queue.length > MAX_REUSABLE_QUEUE_LENGTH) queue.length = 0
    else while (queue.length) queue.pop()
  } finally {
    // A preemption or ordinary effect failure leaves the unprocessed suffix
    // pending. The throwing effect itself has already consumed its slot.
    if (queue.length > 0) {
      const [index] = next as [number]
      if (next.length > 1) {
        let kept = 0
        queue.forEach((effect, i) => {
          if (i >= (next[effect.rank || 0] ?? 0)) queue[kept++] = effect
        })
        queue.length = kept
      } else if (index > 0 && index <= queue.length) {
        queue.copyWithin(0, index)
        queue.length -= index
      }
    }
  }
}

function clearSelectorChecks(): void {
  pendingSelectors = 0
  checkSelectors = undefined
  checkedSelectors = undefined
}

function runScheduledEffect(effect: EffectNode): void {
  const priority = effect.queuedPriority
  effect.queuedPriority = undefined
  if (!effect.selectorCheck) return runEffect(effect)
  if (--pendingSelectors === 0) clearSelectorChecks()
  // A synchronous read must not promote the other consumers of this key.
  if (!transitions) return runEffect(effect)
  const previous = transitions.active
  transitions.active = priority === Priority.Low
  try {
    runEffect(effect)
  } finally {
    transitions.active = previous
  }
}

function checkCycleGuard(effect: EffectNode): boolean {
  let allowed = false
  try {
    allowed = beforeEffectRunGuard(effect)
    return allowed
  } finally {
    if (!allowed) resetGuardedQueues()
  }
}

// Both a rejected run and a throwing guard must stop the entire feedback
// loop. Keep unrelated watchers available for future writes.
function resetGuardedQueues(): void {
  for (const queue of [highPriorityQueue, transitions?.queue]) {
    if (!queue) continue
    for (const queued of queue) {
      transitionTracking?.release(queued)
      queued.queuedPriority = undefined
      if (!queued.disposed) queued.flags = Flags.Watching
    }
  }
  highPriorityQueue.length = 0
  if (transitions) transitions.queue.length = 0
  clearSelectorChecks()
  flushScheduled = false
}

// ============================================================================
// Signal - Inline optimized version
// ============================================================================
/**
 * Create a reactive signal
 * @param initialValue - The initial value
 * @returns A signal accessor function
 */
export function signal<T>(initialValue: T, options?: SignalOptions<T>): SignalAccessor<T> {
  const s: SignalNode<T> = {
    currentValue: initialValue,
    pendingValue: initialValue,
    subs: undefined,
    flags: Flags.Mutable,
  }
  if (options?.equals !== undefined) s.equals = options.equals
  if (options?.name !== undefined) s.name = options.name
  if (options?.devToolsSource !== undefined) s.devToolsSource = options.devToolsSource
  if (isDev) registerSignalDevtools(s)
  const accessor = signalOper.bind(s as any) as SignalAccessor<T> & Record<symbol, boolean>
  accessor[SIGNAL_MARKER] = true
  return accessor as SignalAccessor<T>
}
function signalOper<T>(this: SignalNode<T>, value?: T): T | void {
  if (arguments.length > 0) {
    const next = value as T
    const prev = this.pendingValue
    if (valuesDiffer(this, prev as T, next)) {
      const dirty = this.flags & Flags.Dirty
      this.pendingValue = next
      this.flags = Flags.MutableDirty
      transitionTracking?.record(this as SignalNode)
      if (isDev) updateSignalDevtools(this, next)
      const subs = this.subs
      if (subs !== undefined) {
        propagate(subs)
        if (!batchDepth) scheduleFlush()
      } else if (!dirty) settleUnobservedSignal(this as SignalNode)
    }
    return
  }

  if (cleanupView !== undefined) {
    return readInCleanup<T, SignalNode<T>>(this, this.currentValue, signalOper as () => T)
  }
  if (this.flags & Flags.Dirty && updateSignal(this as any)) {
    const subs = this.subs
    if (subs !== undefined) shallowPropagate(subs)
  }

  const sub = getSignalSubscriber()
  if (sub !== undefined) track(this as any, sub)
  return this.currentValue
}

/** Scopes own nested effects but only an enclosing computation can subscribe. */
export function getSignalSubscriber(): ReactiveNode | undefined {
  let sub = activeSub
  // A running effect that has notified a nested effect is queued before it, and
  // so no longer has Watching set.
  while (sub !== undefined && !(sub.flags & (Flags.Mutable | Flags.WatchingRunning))) {
    sub = sub.subs?.sub
  }
  return sub
}
// ============================================================================
// Computed
// ============================================================================
/**
 * Create a computed reactive value
 * @param getter - The getter function
 * @param options - Computed options
 * @returns A computed accessor function
 */
export function computed<T>(
  getter: (oldValue?: T) => T,
  options?: MemoOptions<T>,
): ComputedAccessor<T> {
  const c = createComputedNode(getter, options)
  if (c.root) {
    // A new lazy memo has no dependencies or user cleanup. In production
    // it can be retired immediately without pulling in the callback runner.
    // Development disposal may invoke devtools and needs cleanup isolation.
    const dispose = () => {
      // An earlier effect or an onDestroy callback may be the first reader.
      if (!c.flags && c.root?.destroying) {
        ;(c.root.memoDisposals ??= []).push(() => disposeComputedPermanently(c))
      } else disposeComputedPermanently(c)
    }
    if (isDev) registerRootCleanup(dispose)
    else if (c.root.destroyed) dispose()
    else c.root.cleanups.push(dispose)
  }
  const bound = (computedOper as (this: ComputedNode<T>) => T).bind(
    c as any,
  ) as ComputedAccessor<T> & Record<symbol, boolean>
  bound[COMPUTED_MARKER] = true
  return bound as ComputedAccessor<T>
}

function createComputedNode<T>(
  getter: (oldValue?: T) => T,
  options?: MemoOptions<T>,
): ComputedNode<T> {
  memoGraph ??= { update: updateDependency, check: checkDirtyGraph }
  const c: ComputedNode<T> = {
    value: undefined as unknown as T,
    subs: undefined,
    deps: undefined,
    depsTail: undefined,
    flags: 0,
    getter,
  }
  if (options?.equals !== undefined) c.equals = options.equals
  if (options?.name !== undefined) c.name = options.name
  if (options?.devToolsSource !== undefined) c.devToolsSource = options.devToolsSource
  if (options?.internal === true) c.devToolsInternal = true
  const root = currentRoot
  if (root) c.root = root
  if (isDev) registerComputedDevtools(c)
  return c
}

/** Internal bridge: one computed node owns both input links and async snapshots. */
export function createAsyncGraphNode<T>(
  getter: () => T,
  onDispose: (publish: (value: T) => void) => void,
  onError: (error: unknown, rejection: boolean) => T,
  options?: MemoOptions<T>,
): { read: () => T; publish: (value: T) => void; invalidate: () => void; dispose: () => void } {
  const node = createComputedNode(getter, options)
  node.retainDependencies = true
  const read = () => {
    try {
      return (computedOper<T>).call(node)
    } catch (error) {
      if (node.disposed) throw error
      const value = withRootContext(node.root, () =>
        onError(error, node.thrownError?.rejection === true),
      )
      node.flags = Flags.Mutable
      node.thrownError = undefined
      publish(value)
      if (activeSub) track(node, activeSub)
      return value
    }
  }
  const publish = (value: T) => {
    if (node.disposed || node.value === value) return
    transitionTracking?.record(node)
    if (node.subs) {
      // The value is already committed. Mark direct consumers dirty so a pull
      // does not treat this as an unchanged synchronous getter evaluation.
      propagate(node.subs)
      shallowPropagate(node.subs)
      if (!batchDepth) scheduleFlush()
    }
    // Queue consumers before recording the snapshot: an async publication may
    // itself be the first work of the next flush, whose cleanup needs this value.
    recordCleanupSnapshot(node, node.value)
    node.value = value
    node.hasValue = true
    if (isDev) updateComputedDevtools(node, value)
  }
  let scheduled = false
  node.onInvalidate = () => {
    if (scheduled || node.disposed) return
    scheduled = true
    enqueueMicrotask(() => {
      scheduled = false
      if (node.disposed) return
      try {
        withNodeTransitions(node, () => untrack(read))
      } catch (error) {
        const value = withRootContext(node.root, () =>
          onError(error, node.thrownError?.rejection === true),
        )
        node.flags = Flags.Mutable
        node.thrownError = undefined
        publish(value)
      }
    })
  }
  const dispose = () => {
    if (node.disposed) return
    // Manual disposal must not pin latest() in a still-live parent.
    if (node.root) unregisterCleanup(node.root, registration[cleanupIndex], registration)
    try {
      onDispose(publish)
    } finally {
      node.onInvalidate = undefined
      disposeComputedPermanently(node)
    }
  }
  // The graph handle doubles as its owner registration. Compaction can
  // update the slot directly without indexing a separate dispose callback.
  const registration = {
    [cleanupIndex]: node.root?.cleanups.length ?? -1,
    [disposeRegistration]: dispose,
    read,
    publish,
    invalidate: () => {
      if (node.disposed) return
      transitionTracking?.record(node, true)
      node.flags |= Flags.Dirty
      node.onInvalidate?.()
      if (node.subs) {
        propagate(node.subs)
        if (!batchDepth) scheduleFlush()
      }
    },
    dispose,
  }
  if (node.root) registerRootCleanup(registration)
  return registration
}
function computedOper<T>(this: ComputedNode<T>): T {
  if (cleanupView !== undefined) return readMemoInCleanup(this)

  if (isComputedDisposed(this)) return this.getter(undefined)

  try {
    if (checkSelectors && this.deps && !(this.flags & (Flags.Dirty | Flags.Running))) {
      checkSelectors(this as ReactiveNode)
    }
    const flags = this.flags

    if (flags & (Flags.Dirty | Flags.Pending)) {
      let dirty: boolean
      try {
        dirty = !!(flags & Flags.Dirty) || (!!this.deps && checkDirty(this.deps, this))
      } catch {
        // Re-enter the getter so its conditional reads and local catch execute.
        // A failed upstream memo rethrows its cached error at the actual read.
        dirty = true
      }
      if (dirty) {
        // An early pull can cache a failure before the other pending readers
        // check their dependencies. Notify them before rethrowing it below.
        if (updateDependency(this) && this.subs) shallowPropagate(this.subs)
      } else {
        this.flags = flags & ~Flags.Pending
        transitionTracking?.release(this)
      }
    } else if (!flags) {
      this.depsTail = undefined
      if (asyncReadsUsed) resetAsyncReads(this)
      this.flags = Flags.MutableRunning
      const prevSub = setActiveSub(this)
      try {
        this.value = withRootContext(this.root, readComputed<T>, this, undefined)
        this.hasValue = true
        if (isDev) updateComputedDevtools(this, this.value)
      } catch (err) {
        // A tracked caller may catch this failure and render a fallback.
        // Retain the reads that can invalidate it, just as on later failures.
        // Unobserved synchronous reads must still be able to retry directly.
        if ((asyncReadsUsed && this.asyncReads?.size) || (prevSub && this.deps)) {
          this.flags = Flags.Mutable
          this.thrownError = memoFailure(this, err)
          if (isComputedDisposed(this)) this.depsTail = undefined
        } else {
          this.flags = 0
          this.depsTail = undefined
          if (isComputedDisposed(this)) this.thrownError = { error: err }
        }
        purgeDeps(this)
        throw err
      } finally {
        setActiveSub(prevSub)
        if (this.flags & Flags.Running) {
          this.flags &= ~Flags.Running
        }
      }
    }

    if (isComputedDisposed(this)) {
      this.depsTail = undefined
      purgeDeps(this)
      return this.getter(undefined)
    }
    if (activeSub !== undefined) track(this, activeSub)
    if (this.thrownError !== undefined) throw this.thrownError.error
    return this.value
  } catch (error) {
    if (isAsyncRejection(error, this) || this.thrownError?.rejection) registerAsyncRejection(error)
    throw error
  } finally {
    // A cached synchronous failure is also an observable dependency. A local
    // catch must remain subscribed so recovery to the previous value can retry.
    if (!isComputedDisposed(this) && this.thrownError !== undefined && activeSub) {
      track(this, activeSub)
    }
    // Failed async reads still establish the edge needed to retry. Status reads
    // on an async node are deliberately nonblocking; its value accessor opts in.
    if (
      asyncReadsUsed &&
      !isComputedDisposed(this) &&
      !this.retainDependencies &&
      this.asyncReads?.size
    ) {
      if (activeSub) track(this, activeSub)
      this.asyncReader ??= (computedOper as (this: ComputedNode<T>) => T).bind(this)
      trackAsyncRead(this.asyncReader)
    }
  }
}

function isComputedDisposed(computed: { disposed?: boolean }): boolean {
  return computed.disposed === true
}

function readDisposedComputed<T>(this: ComputedNode<T>): T {
  if (this.thrownError !== undefined) throw this.thrownError.error
  if (this.hasValue === true) return this.value
  const message = isDev
    ? '[fict] Cannot read a memo disposed before its first successful evaluation.'
    : 'FICT:E_DISPOSED_MEMO'
  throw new Error(message)
}
// ============================================================================
// Effect
// ============================================================================
/**
 * Create a reactive effect
 * @param fn - The effect function
 * @param options - Effect options
 * @returns An effect disposer function
 */
export function effect(fn: () => void, options?: EffectOptions): EffectDisposer {
  return effectWithCleanup(fn, undefined, undefined, options)
}

/**
 * Create a reactive effect with a custom cleanup runner
 * The cleanup runner is called BEFORE signal values are committed, allowing
 * cleanup functions to access the previous values of signals.
 * @param fn - The effect function
 * @param cleanupRunner - Function to run cleanups before signal value commit
 * @param root - Root context for error/suspense handling (defaults to current root)
 * @returns An effect disposer function
 */
export function effectWithCleanup(
  fn: () => void,
  cleanupRunner: (() => void) | undefined,
  root?: RootContext,
  options?: EffectOptions,
  onDispose?: () => void,
): EffectDisposer {
  const e: EffectNode = {
    fn,
    disposed: false,
    subs: undefined,
    deps: undefined,
    depsTail: undefined,
    flags: 0,
    runCleanup: cleanupRunner,
    onDispose: onDispose ?? disposedEffect,
    root: root ?? currentRoot,
  }
  // Only managed render bindings opt into one-shot release at startup.
  startEffect(e, options)
  const disposer = effectOper.bind(e) as EffectDisposer & Record<symbol, boolean>
  disposer[EFFECT_MARKER] = true
  return disposer as EffectDisposer
}

function startEffectInRoot(e: EffectNode): void {
  if (!e.prepare) return e.fn()
  const value = e.prepare()
  if (value !== skipCommit) e.fn(value)
}

function rollbackReactiveNode(node: ReactiveNode, release = disposeNode): void {
  tryRollback(release, node, '[fict] Failed to roll back a rejected reactive scope.')
}

/** Attach and run an effect. False means the one-shot binding was released. */
export function startEffect(
  e: EffectNode,
  options?: EffectOptions,
  releaseUnobserved?: EffectCleanupScope,
  managed = false,
): boolean {
  attachEffect(e, options, managed)
  return runInitialEffect(e, releaseUnobserved)
}

/** Give the effect its owner in the graph. It has no dependencies before its first run. */
export function attachEffect(e: EffectNode, options?: EffectOptions, managed = false): void {
  if (options?.name !== undefined) e.name = options.name
  if (options?.devToolsSource !== undefined) e.devToolsSource = options.devToolsSource
  if (isDev) {
    registerEffectDevtools(e)
    e.fn = wrapEffectFnWithDevtoolsTiming(e, e.fn, managed)
  }
  if (activeSub !== undefined) link(e, activeSub, cycle, true)
}

function runInitialEffect(e: EffectNode, releaseUnobserved?: EffectCleanupScope): boolean {
  e.flags = Flags.WatchingRunning
  const prevSub = activeSub
  activeSub = e
  // A fresh subscriber inside teardown must read current values and link
  // them normally, even though its caller still needs the old snapshot.
  const previousView = cleanupView
  ++initialDepth
  cleanupView = undefined

  let complete = false
  try {
    if (e.runCleanup || e.prepare) {
      withRootContext(e.root, startEffectInRoot, e)
    } else {
      withRootContext(e.root, e.fn)
    }
    complete = true
  } finally {
    activeSub = prevSub
    cleanupView = previousView
    if (!--initialDepth) pendingSelfWrite = false
    runCycle = ++cycle
    if (e.disposed === true) {
      e.depsTail = undefined
      if (complete) purgeDeps(e)
      else rollbackReactiveNode(e, purgeDeps)
    } else if (!complete) {
      // Initial execution failed: fully detach partially collected graph links.
      rollbackReactiveNode(e)
    } else {
      e.flags &= ~Flags.Running
    }
  }
  if ((e.flags & Flags.SelfNotified) === Flags.SelfNotified) {
    requeueSelfNotifiedEffect(e, e.flags)
  }

  if (releaseUnobserved && e.deps === undefined && !releaseUnobserved.cleanups) {
    // The initial body has completed. With neither subscriptions nor owned
    // children/cleanup there is no future work to retain in its owner graph.
    disposeNode(e)
    return false
  }
  return true
}

function disposedEffect(): void {}

export const disposeEffectNode: (node: EffectNode) => void = disposeNode

function effectOper(this: EffectNode | EffectScopeNode): void {
  disposeNode(this)
}
// ============================================================================
// Effect Scope
// ============================================================================
/**
 * Create a reactive effect scope
 * @param fn - The scope function
 * @returns An effect scope disposer function
 */
export function effectScope(fn: () => void): EffectScopeDisposer {
  const scope = collectScope(fn)
  const disposer = effectOper.bind(scope) as EffectScopeDisposer & Record<symbol, boolean>
  disposer[EFFECT_SCOPE_MARKER] = true
  return disposer as EffectScopeDisposer
}

export function createScopeNode(): EffectScopeNode {
  return {
    deps: undefined,
    depsTail: undefined,
    subs: undefined,
    flags: 0,
  }
}

// An isolated render scope never collects more dependencies. A row can
// reuse the registrations already below its cleanup instead of keeping a
// separate array. Require the exact same children in the exact same order.
// Raw effects, untracked children and other owners keep the normal graph.
function renderDisposer(scope: EffectScopeNode, root?: RootContext): () => void {
  if (root && !root.destroying && !root.destroyed && !scope.subs) {
    let link = scope.deps
    const entries = root.cleanups
    for (let i = 0; i < entries.length; i++) {
      const entry = entries[i]!
      // Root callbacks and row listeners drain later, in reverse order.
      // Never treat a host property named onDispose as an effect hook.
      if (typeof entry === 'function' || EVENT_CLEANUPS in entry || !('onDispose' in entry))
        continue
      if (
        !link ||
        link.dep.subs !== link ||
        link.nextSub ||
        (link.dep as EffectNode).onDispose !== entry
      )
        return effectOper.bind(scope)
      link = link.nextDep
    }
    if (!link) {
      // Transfer ownership, without unwatched(). The row still owns the effects.
      for (link = scope.deps; link; link = link.nextDep) link.dep.subs = undefined
      scope.deps = scope.depsTail = undefined
      return releaseRenderEffects
    }
  }
  return effectOper.bind(scope)
}

// Later registrations have already been popped. Stops preserve the order
// of surviving children. While destroying, stops revoke their node in place.
// Exclude callbacks appended by a reentrant cleanup from this forward pass.
function releaseRenderEffects(): void {
  const root = currentRoot!
  const list = root.destroying ? root.cleanups : root.cleanups.slice()
  let failure: { error: unknown } | undefined
  for (let i = 0, end = list.length; i < end; i++) {
    const entry = list[i]
    if (!entry || typeof entry === 'function' || EVENT_CLEANUPS in entry) continue
    const child = entry as EffectRegistration
    if (!child.onDispose) continue
    try {
      disposeNode(child)
    } catch (error) {
      failure ??= { error }
    }
  }
  if (failure) throw failure.error
}

// A failed render releases all children before the root rolls back.
export function finishRenderScope(scope: EffectScopeNode, complete: boolean): void {
  activeSub = undefined
  if (!complete) {
    // This runs in finally while the render error is still propagating.
    const root = currentRoot
    if (root) root.rollingBack = true
    rollbackReactiveNode(scope)
    return
  }
  const root = currentRoot
  if (scope.deps) registerRootCleanup(renderDisposer(scope, root))
  if (root && !root.destroying && !root.destroyed) trimCleanups(root)
}

function collectScope(fn: () => void): EffectScopeNode {
  const scope = createScopeNode()
  const prevSub = activeSub
  if (prevSub !== undefined) link(scope, prevSub, 0, true)
  activeSub = scope
  let complete = false
  try {
    fn()
    complete = true
    return scope
  } finally {
    activeSub = prevSub
    if (!complete) rollbackReactiveNode(scope)
  }
}

// ============================================================================
// Trigger
// ============================================================================
/**
 * Trigger a reactive computation without creating a persistent subscription
 * @param fn - The function to run
 */
export function trigger(fn: () => void): void {
  const sub: SubscriberNode = { deps: undefined, depsTail: undefined, flags: Flags.Watching }
  const prevSub = activeSub
  activeSub = sub as ReactiveNode

  try {
    fn()
  } finally {
    activeSub = prevSub
    while (sub.deps !== undefined) {
      const dep = sub.deps.dep
      detachLink(sub.deps, sub, unwatched)
      const subs = dep.subs
      if (subs !== undefined) {
        sub.flags = 0
        propagate(subs)
        shallowPropagate(subs)
      }
    }
    if (!batchDepth) scheduleFlush()
  }
}
// ============================================================================
// Batch processing & Utility API
// ============================================================================
/**
 * Start a batch of updates
 */
export function startBatch(): void {
  const enteringOuterBatch = batchDepth === 0
  ++batchDepth
  if (enteringOuterBatch && isDev) {
    batchStartDevtools()
  }
}
/**
 * End a batch of updates and flush effects
 */
export function endBatch(): void {
  if (batchDepth === 0) return
  --batchDepth
  if (batchDepth === 0) {
    if (isDev) {
      batchEndDevtools()
    }
    flush()
  }
}
/**
 * Execute a function in a batch
 * @param fn - The function to execute
 * @returns The return value of the function
 */
export function batch<T>(fn: () => T): T {
  const enteringOuterBatch = batchDepth === 0
  ++batchDepth
  if (enteringOuterBatch && isDev) {
    batchStartDevtools()
  }
  let result: T
  try {
    result = fn()
  } catch (error) {
    // A failed callback still flushes its writes. Only this path has a
    // prior exception to preserve, including a thrown undefined.
    if (--batchDepth === 0) {
      if (isDev) batchEndDevtools()
      try {
        flush()
      } catch {
        // The callback error wins.
      }
    }
    throw error
  }
  if (--batchDepth === 0) {
    if (isDev) batchEndDevtools()
    flush()
  }
  return result
}
/**
 * Get the current active subscriber
 * @returns The active subscriber or undefined
 */
export function getActiveSub(): ReactiveNode | undefined {
  return activeSub
}

/** Whether a change of a value that is read now runs the reader again. A scope only owns nodes. */
export function isTracking(): boolean {
  return activeSub !== undefined && ('getter' in activeSub || 'fn' in activeSub)
}

// Set these before publishing the first read or wait. Keep the flags set
// across scheduler resets because a live graph can outlast its queue.
// Synchronous consumers can omit both cleanup paths at bundle time.
let asyncReadsUsed = false
let suspensionUsed = false

interface AsyncErrorTarget {
  asyncFailure?: { error: unknown } | undefined
}
let asyncErrorTarget: AsyncErrorTarget | undefined

/** Preserve original rejection values, including thenables, across untracked reads. */
export function withAsyncErrorScope<T>(target: AsyncErrorTarget, fn: () => T): T {
  const previous = asyncErrorTarget
  asyncErrorTarget = target
  if (asyncReadsUsed && target.asyncFailure) target.asyncFailure = undefined
  try {
    return fn()
  } finally {
    asyncErrorTarget = previous
  }
}

// Sources register their value read before publishing a rejection. Consumers
// may forward the same rejection after restoring an outer error scope.
export function registerAsyncRejection(error: unknown): void {
  if (!asyncReadsUsed) return
  const target = (activeSub ?? asyncErrorTarget) as AsyncErrorTarget | undefined
  if (target) target.asyncFailure = { error }
}

export function isAsyncRejection(
  error: unknown,
  target: AsyncErrorTarget | ReactiveNode | undefined = activeSub ?? asyncErrorTarget,
): boolean {
  if (!asyncReadsUsed) return false
  const failure = (target as AsyncErrorTarget | undefined)?.asyncFailure
  return failure !== undefined && Object.is(failure.error, error)
}

/** Register a current-value read, separate from nonblocking status/stale reads. */
export function registerAsyncRead(read: () => unknown, snapshot: AsyncSnapshot<unknown>): void {
  // An untracked value read can still reject into an error scope. Only
  // async sources enable this path. Computed readers forward existing reads.
  asyncReadsUsed = true
  trackAsyncRead(read)
  if (snapshot.status === 'errored') registerAsyncRejection(snapshot.error)
}

function resetAsyncReads(sub: BaseNode): void {
  sub.asyncReads?.clear()
  if (sub.asyncFailure) sub.asyncFailure = undefined
}

function trackAsyncRead(read: () => unknown): void {
  const sub = activeSub
  if (sub && (('getter' in sub && sub.getter !== undefined) || 'fn' in sub)) {
    ;(sub.asyncReads ??= new Set()).add(read)
  }
}

/** A pending render read needs a reactive continuation to resume in place. */
export function hasAsyncReadConsumer(): boolean {
  const target = activeSub ?? asyncErrorTarget
  return target !== undefined && ('fn' in target || ('getter' in target && !!target.getter))
}

/** Register a boundary wait against the consumer's current reactive lifetime. */
export function registerAsyncSuspension(
  token: unknown,
  settled: () => void,
): (() => void) | undefined {
  const consumer = (activeSub ?? asyncErrorTarget) as BaseNode | undefined
  if (!consumer || !hasAsyncReadConsumer()) return undefined
  if (consumer.asyncSuspension?.token === token) return undefined
  consumer.asyncSuspension?.release()
  const wait: AsyncSuspension = {
    token,
    consumer,
    settled,
    release: () => {
      const owner = wait.consumer
      const notify = wait.settled
      wait.consumer = undefined
      wait.settled = undefined
      if (owner?.asyncSuspension === wait) owner.asyncSuspension = undefined
      notify?.()
    },
  }
  suspensionUsed = true
  consumer.asyncSuspension = wait
  return wait.release
}
/**
 * Set the active subscriber
 * @param sub - The new active subscriber
 * @returns The previous active subscriber
 */
export function setActiveSub(sub: ReactiveNode | undefined): ReactiveNode | undefined {
  const prev = activeSub
  activeSub = sub
  return prev
}
/**
 * Get the current batch depth
 * @returns The current batch depth
 */
export function getBatchDepth(): number {
  return batchDepth
}
/**
 * Reset all global reactive state for test isolation.
 * ONLY use this in test setup/teardown - never in production code.
 * This clears effect queues, resets batch depth, and clears pending flushes.
 */
export function __resetReactiveState(): void {
  asyncErrorTarget = undefined
  releaseCleanupSnapshots()
  for (const effect of highPriorityQueue) {
    if (effect) {
      transitionTracking?.release(effect)
      effect.queuedPriority = undefined
    }
  }
  for (const effect of transitions?.queue ?? []) {
    if (effect) {
      transitionTracking?.release(effect)
      effect.queuedPriority = undefined
    }
  }
  highPriorityQueue.length = 0
  if (transitions) transitions.queue.length = 0
  batchDepth = 0
  activeSub = undefined
  flushScheduled = false
  flushState = FlushState.Idle
  pendingSelfWrite = false
  if (transitions) transitions.active = false
  cycle = runCycle = settledCycle = 0
  cleanupView = undefined
  clearSelectorChecks()
  clearDevtoolsSignalSetters()
}
/**
 * Execute a function without tracking dependencies
 * @param fn - The function to execute
 * @returns The return value of the function
 */
export function untrack<T>(fn: () => T): T {
  const prev = activeSub
  const previousErrorTarget = asyncErrorTarget
  if (prev) asyncErrorTarget = prev as AsyncErrorTarget
  activeSub = undefined
  try {
    return prev === undefined ? fn() : runOutsideComponentRender(fn)
  } finally {
    activeSub = prev
    asyncErrorTarget = previousErrorTarget
  }
}
/**
 * Peek at a reactive value without tracking it as a dependency
 * @param accessor - The accessor function
 * @returns The value
 */
export function peek<T>(accessor: () => T): T {
  return untrack(accessor)
}
// This ensures correct detection even after minification
/**
 * Check if a function is a signal accessor
 * @param fn - The function to check
 * @returns True if the function is a signal accessor
 */
export function isSignal(fn: unknown): fn is SignalAccessor<unknown> {
  return typeof fn === 'function' && (fn as ReactiveMarkers)[SIGNAL_MARKER] === true
}
/**
 * Check if a function is a computed accessor
 * @param fn - The function to check
 * @returns True if the function is a computed accessor
 */
export function isComputed(fn: unknown): fn is ComputedAccessor<unknown> {
  return typeof fn === 'function' && (fn as ReactiveMarkers)[COMPUTED_MARKER] === true
}
/**
 * Check if a function is an effect disposer
 * @param fn - The function to check
 * @returns True if the function is an effect disposer
 */
export function isEffect(fn: unknown): fn is EffectDisposer {
  return typeof fn === 'function' && (fn as ReactiveMarkers)[EFFECT_MARKER] === true
}
/**
 * Check if a function is an effect scope disposer
 * @param fn - The function to check
 * @returns True if the function is an effect scope disposer
 */
export function isEffectScope(fn: unknown): fn is EffectScopeDisposer {
  return typeof fn === 'function' && (fn as ReactiveMarkers)[EFFECT_SCOPE_MARKER] === true
}
// ============================================================================
// Transition Context (for priority scheduling)
// ============================================================================
/**
 * Set the transition context
 * @param value - Whether we're inside a transition
 * @returns The previous transition context value
 */
export function setTransitionContext(value: boolean): boolean {
  const state = (transitions ??= { queue: [], active: false })
  const prev = state.active
  state.active = value
  return prev
}
/**
 * Get the current transition context
 * @returns True if currently inside a transition
 */
export function getTransitionContext(): boolean {
  return transitions?.active ?? false
}
// Export aliases for API compatibility
export { signal as createSignal }
export type { SignalAccessor as Signal }

export { flush, link, unlink, propagate, checkDirty, shallowPropagate }
export default {
  signal,
  computed,
  effect,
  effectScope,
  trigger,
  batch,
  startBatch,
  endBatch,
  flush,
  untrack,
  peek,
  isSignal,
  isComputed,
  isEffect,
  isEffectScope,
  getActiveSub,
  setActiveSub,
  getBatchDepth,
  link,
  unlink,
  propagate,
  checkDirty,
  shallowPropagate,
  createReactiveSystem,
  ReactiveFlags,
}

interface DevtoolsIdentifiable {
  __id?: number
}

let registerSignalDevtools: <T>(node: SignalNode<T>) => number | undefined = () => undefined
let updateSignalDevtools: <T>(node: SignalNode<T>, value: unknown) => void = () => {}
let disposeSignalDevtools: <T>(node: SignalNode<T>) => void = () => {}
let registerComputedDevtools: <T>(node: ComputedNode<T>) => number | undefined = () => undefined
let updateComputedDevtools: <T>(node: ComputedNode<T>, value: unknown) => void = () => {}
let disposeComputedDevtools: <T>(node: ComputedNode<T>) => void = () => {}
let registerEffectDevtools: (node: EffectNode) => number | undefined = () => undefined
let effectRunDevtools: (node: EffectNode, duration?: number) => void = () => {}
let wrapEffectFnWithDevtoolsTiming: (
  node: EffectNode,
  fn: EffectNode['fn'],
  managed: boolean,
) => EffectNode['fn'] = (_node, fn) => fn
let effectCleanupDevtools: (node: EffectNode) => void = () => {}
let disposeEffectDevtools: (node: EffectNode) => void = () => {}
let trackDependencyDevtools: (dep: ReactiveNode, sub: ReactiveNode) => void = () => {}
let untrackDependencyDevtools: (dep: ReactiveNode, sub: ReactiveNode) => void = () => {}
let batchStartDevtools: () => void = () => {}
let batchEndDevtools: () => void = () => {}
let flushStartDevtools: () => void = () => {}
let flushEndDevtools: () => void = () => {}
let clearDevtoolsSignalSetters: () => void = () => {}

// Keep this as a direct conditional expression (instead of `if (isDev)`) so
// bundlers can eliminate the entire devtools setup block when `__DEV__` is
// defined as `false` in production builds.
if (
  typeof __DEV__ !== 'undefined'
    ? __DEV__
    : typeof process !== 'undefined' && process.env?.NODE_ENV !== 'production'
) {
  // Unified ID counter for all reactive nodes (signal/computed/effect)
  // to prevent ID collisions when storing in single devtools maps
  let nextDevtoolsId = 0
  const getSignalSetterMap = () => {
    if (typeof globalThis === 'undefined') return undefined
    const global = globalThis as typeof globalThis & {
      __FICT_DEVTOOLS_SIGNALS__?: Map<number, (value: unknown) => void>
    }
    if (!global.__FICT_DEVTOOLS_SIGNALS__) {
      global.__FICT_DEVTOOLS_SIGNALS__ = new Map<number, (value: unknown) => void>()
    }
    return global.__FICT_DEVTOOLS_SIGNALS__
  }

  const getExistingSignalSetterMap = () => {
    if (typeof globalThis === 'undefined') return undefined
    return (
      globalThis as typeof globalThis & {
        __FICT_DEVTOOLS_SIGNALS__?: Map<number, (value: unknown) => void>
      }
    ).__FICT_DEVTOOLS_SIGNALS__
  }

  registerSignalDevtools = node => {
    const hook = getDevtoolsHook()
    if (!hook) return undefined
    const id = ++nextDevtoolsId
    const options: { name?: string; source?: string } = {}
    if (node.name !== undefined) options.name = node.name
    if (node.devToolsSource !== undefined) options.source = node.devToolsSource
    const ownerId = __fictGetCurrentComponentId()
    if (ownerId !== undefined) (options as any).ownerId = ownerId
    hook.registerSignal(id, node.currentValue, options)
    ;(node as SignalNode & DevtoolsIdentifiable).__id = id
    getSignalSetterMap()?.set(id, value => {
      signalOper.call(node as SignalNode<unknown>, value)
    })
    return id
  }

  updateSignalDevtools = (node, value) => {
    const hook = getDevtoolsHook()
    if (!hook) return
    const id = (node as SignalNode & DevtoolsIdentifiable).__id
    if (id) hook.updateSignal(id, value)
  }

  disposeSignalDevtools = node => {
    const identifiable = node as SignalNode & DevtoolsIdentifiable
    const id = identifiable.__id
    if (!id) return
    const hook = getDevtoolsHook()
    hook?.disposeSignal?.(id)
    getExistingSignalSetterMap()?.delete(id)
    delete identifiable.__id
  }

  registerComputedDevtools = node => {
    const hook = getDevtoolsHook()
    if (!hook) return undefined
    if (node.devToolsInternal) return undefined
    const id = ++nextDevtoolsId
    const options: { name?: string; source?: string } = {}
    if (node.name !== undefined) options.name = node.name
    if (node.devToolsSource !== undefined) options.source = node.devToolsSource
    const ownerId = __fictGetCurrentComponentId()
    if (ownerId !== undefined) (options as any).ownerId = ownerId
    ;(options as any).hasValue = false
    hook.registerComputed(id, node.value, options)
    ;(node as ComputedNode & DevtoolsIdentifiable).__id = id
    return id
  }

  updateComputedDevtools = (node, value) => {
    const hook = getDevtoolsHook()
    if (!hook) return
    const id = (node as ComputedNode & DevtoolsIdentifiable).__id
    if (id) hook.updateComputed(id, value)
  }

  disposeComputedDevtools = node => {
    const identifiable = node as ComputedNode & DevtoolsIdentifiable
    const id = identifiable.__id
    if (!id) return
    const hook = getDevtoolsHook()
    hook?.disposeComputed?.(id)
    delete identifiable.__id
  }

  registerEffectDevtools = node => {
    const hook = getDevtoolsHook()
    if (!hook) return undefined
    const id = ++nextDevtoolsId
    const options: { ownerId?: number; source?: string } = {}
    const ownerId = __fictGetCurrentComponentId()
    if (ownerId !== undefined) options.ownerId = ownerId
    if (node.devToolsSource !== undefined) options.source = node.devToolsSource
    hook.registerEffect(id, Object.keys(options).length > 0 ? options : undefined)
    ;(node as EffectNode & DevtoolsIdentifiable).__id = id
    return id
  }

  effectRunDevtools = (node, duration) => {
    const hook = getDevtoolsHook()
    if (!hook) return
    const id = (node as EffectNode & DevtoolsIdentifiable).__id
    if (id) hook.effectRun(id, duration)
  }

  wrapEffectFnWithDevtoolsTiming = (node, fn, managed) => {
    return value => {
      const startedAt = performance.now()
      try {
        if (managed) fn.call(node, value)
        else fn()
      } finally {
        effectRunDevtools(node, performance.now() - startedAt)
      }
    }
  }

  effectCleanupDevtools = node => {
    const hook = getDevtoolsHook()
    if (!hook) return
    const id = (node as EffectNode & DevtoolsIdentifiable).__id
    if (id) hook.effectCleanup?.(id)
  }

  disposeEffectDevtools = node => {
    const identifiable = node as EffectNode & DevtoolsIdentifiable
    const id = identifiable.__id
    if (!id) return
    const hook = getDevtoolsHook()
    hook?.disposeEffect?.(id)
    delete identifiable.__id
  }

  trackDependencyDevtools = (dep, sub) => {
    const hook = getDevtoolsHook()
    if (!hook?.trackDependency) return
    const depId = (dep as ReactiveNode & DevtoolsIdentifiable).__id
    const subId = (sub as ReactiveNode & DevtoolsIdentifiable).__id
    if (depId && subId) hook.trackDependency(subId, depId)
  }

  untrackDependencyDevtools = (dep, sub) => {
    const hook = getDevtoolsHook()
    const depId = (dep as ReactiveNode & DevtoolsIdentifiable).__id
    const subId = (sub as ReactiveNode & DevtoolsIdentifiable).__id
    if (depId && subId) hook?.untrackDependency?.(subId, depId)
    // A keyed signal expires with its last subscription. Remove
    // its global setter after reporting the edge, even if DevTools disconnected.
    if (depId && !dep.subs && isKeyedSignal(dep)) {
      disposeSignalDevtools(dep)
    }
  }

  batchStartDevtools = () => {
    const hook = getDevtoolsHook()
    hook?.batchStart?.()
  }

  batchEndDevtools = () => {
    const hook = getDevtoolsHook()
    hook?.batchEnd?.()
  }

  flushStartDevtools = () => {
    const hook = getDevtoolsHook()
    hook?.flushStart?.()
  }

  flushEndDevtools = () => {
    const hook = getDevtoolsHook()
    hook?.flushEnd?.()
  }

  clearDevtoolsSignalSetters = () => {
    getExistingSignalSetterMap()?.clear()
  }
}

// ============================================================================
// Selector
// ============================================================================
// Map conflates +0 and -0. Only custom predicates can distinguish them.
const negativeZeroKey = /* @__PURE__ */ Symbol()
const selectorStrictEquality = (a: unknown, b: unknown): boolean => a === b

// Most keys are unselected. Their initial answer, idle flags and signal
// operator never change until an update. Share these immutable defaults
// across selectors, keeping both the key and its subscriptions private.
const SelectorSignal = /* @__PURE__ */ (() => {
  class SelectorSignal<K> implements KeyedSignal<K, boolean> {
    declare currentValue: boolean
    declare pendingValue: boolean
    declare flags: Flags
    declare signal: SignalAccessor<boolean>
    subs: Link | undefined = undefined
    constructor(
      readonly key: K,
      readonly keyMap: KeyedSignalIndex<K, boolean>,
      selected: boolean,
    ) {
      if (selected !== false) this.currentValue = this.pendingValue = selected
    }
  }

  Object.assign(SelectorSignal.prototype, {
    currentValue: false,
    pendingValue: false,
    flags: Flags.Mutable,
    signal: signalOper as SignalAccessor<boolean>,
  })
  return SelectorSignal
})()

// Internal keyed dependencies share the signal operator. Never pass an
// unbound signal method to user code.
export interface KeyedSignalIndex<K, T> {
  /** Install a missing key or return the observer already subscribed to it. */
  insert(entry: KeyedSignal<K, T>): KeyedSignal<K, T> | undefined
  /** Delete only if this exact observer still owns the key. */
  remove(entry: KeyedSignal<K, T>): boolean
  selector?: EffectNode | undefined
}

export class KeyedSignalMap<K, T>
  extends Map<K, KeyedSignal<K, T>>
  implements KeyedSignalIndex<K, T>
{
  selector?: EffectNode | undefined

  insert(entry: KeyedSignal<K, T>) {
    const existing = this.get(entry.key)
    if (!existing) this.set(entry.key, entry)
    return existing
  }

  remove(entry: KeyedSignal<K, T>) {
    return this.get(entry.key) === entry && this.delete(entry.key)
  }
}

export interface KeyedSignal<K, T> extends SignalNode<T> {
  key: K
  keyMap: KeyedSignalIndex<K, T>
  nextKey?: KeyedSignal<K, T> | undefined
  signal: SignalAccessor<T>
}

function isKeyedSignal(node: ReactiveNode): node is KeyedSignal<unknown, unknown> {
  return 'keyMap' in node
}

// Store observers always carry equality and index links. Construct them
// together without making every selector key pay for these two slots.
export function createPropertySignal<K, T>(
  keyMap: KeyedSignalIndex<K, T>,
  key: K,
  value: T,
  equals: (a: T, b: T) => boolean = Object.is,
): KeyedSignal<K, T> | undefined {
  return registerKeyedSignal({
    key,
    keyMap,
    currentValue: value,
    pendingValue: value,
    subs: undefined,
    flags: Flags.Mutable,
    equals,
    nextKey: undefined,
    signal: signalOper as SignalAccessor<T>,
  })
}

function registerKeyedSignal<K, T>(node: KeyedSignal<K, T>): KeyedSignal<K, T> | undefined {
  const selector = isDev && node.keyMap.selector
  if (isDev) registerSignalDevtools(node)
  // Initial sampling and DevTools hooks can synchronously stop the reader
  // or its selector. An edge that was never attached cannot clean up this key.
  if (!getSignalSubscriber() || (isDev && selector && !node.keyMap.selector)) {
    if (isDev) disposeSignalDevtools(node)
    return undefined
  }
  // A proxy trap, selector predicate or DevTools hook may have installed a
  // reader while the initial value was being sampled. Keep its live edges.
  const existing = node.keyMap.insert(node)
  if (isDev && existing) disposeSignalDevtools(node)
  return existing ?? node
}

// Selectors only notify changed keys. A cached memo can be pulled before
// that notification, including through another cached memo.
function checkSelectorDependencies(node: ReactiveNode): void {
  const seen = (checkedSelectors ??= new WeakSet())
  if (seen.has(node)) return
  seen.add(node)
  let link = node.deps
  let stack: (Link | EffectNode)[] | undefined
  for (;;) {
    while (link) {
      const dep = link.dep
      link = link.nextDep
      const selector = isKeyedSignal(dep) ? dep.keyMap.selector : undefined
      const child = selector ?? (memoGraph && 'getter' in dep && dep.getter ? dep : undefined)
      if (!child || child.flags & Flags.Running || seen.has(child)) continue
      if (selector ? hasPendingOwner(selector) : child.flags & Flags.Dirty) continue
      seen.add(child)
      // Pull upstream sources before a selector that consumes them. A
      // deep chain does not consume a JS stack frame for each key.
      if (link) (stack ??= []).push(link)
      if (selector) (stack ??= []).push(selector)
      link = child.deps
    }
    const next = stack?.pop()
    if (!next) return
    if ('dep' in next) link = next
    else if (next.queuedPriority !== undefined) {
      // Each upstream publication can enqueue another selector. Reuse
      // this walk while consuming its already-checked inputs.
      checkedSelectors = seen
      runPendingSelector(next)
    }
  }
}

// An owner may remove a child selector on this turn. Inspect its old
// dependency only after the owner has had a chance to change branches.
function hasPendingOwner(selector: EffectNode): boolean {
  let owner = selector.subs?.sub
  while (owner) {
    if (owner.flags & (Flags.Pending | Flags.Dirty)) return true
    if (owner.flags & Flags.Mutable) break
    owner = owner.subs?.sub
  }
  return false
}

function runPendingSelector(effect: EffectNode): void {
  if (effect.queuedPriority === undefined || effect.disposed) return
  if (flushState !== FlushState.Running || checkCycleGuard(effect)) runScheduledEffect(effect)
}

/**
 * Create a selector signal that efficiently updates only when the selected key matches.
 * Useful for large lists where only one item is selected.
 *
 * @param source - The source signal returning the current key
 * @param equalityFn - Optional predicate comparing a key with the current source value
 * @returns A selector function that reactively reports whether a key matches
 */
export function createSelector<T, U = T>(
  source: () => T,
  equalityFn: (key: U, value: T) => boolean = selectorStrictEquality,
): (key: U) => boolean {
  // The owned effect runs synchronously before the predicate escapes.
  let current: T
  let read: (() => T) | undefined = source
  type Key = U | typeof negativeZeroKey
  const observers = new KeyedSignalMap<Key, boolean>()
  const usesStrictEquality = equalityFn === selectorStrictEquality

  const update = () => {
    if (!observers.selector) {
      const effect = activeSub as EffectNode
      effect.selectorCheck = checkSelectorDependencies
      observers.selector = effect
    }
    const next = read!()
    if (!read || (usesStrictEquality && current === next)) return
    if (!observers.size) {
      current = next
      return
    }

    if (usesStrictEquality) {
      observers.get(current as unknown as U)?.signal(false)
      // Map uses SameValueZero, which considers NaN equal to itself. The
      // default selector predicate uses strict equality, so NaN never matches.
      if (next === next) observers.get(next as unknown as U)?.signal(true)
    } else {
      // The old source may have changed in place. Compare once per key
      // against the last published answer, including uncommitted writes.
      let updates: [KeyedSignal<Key, boolean>, boolean][] | undefined
      for (const observer of observers.values()) {
        const key = observer.key
        const isSelected = equalityFn(key === negativeZeroKey ? (-0 as U) : key, next)
        if (!read) return
        if (observer.pendingValue !== isSelected) {
          ;(updates ??= []).push([observer, isSelected])
        }
      }
      // Finish every comparison before publishing in case a predicate throws.
      if (updates) {
        for (const [observer, isSelected] of updates) observer.signal(isSelected)
      }
    }

    current = next
  }

  // Both a root and a detached effect scope can end the selector. Escaped
  // predicates keep the frozen answer without keeping the source or owner.
  const release = () => {
    read = undefined
    observers.selector = undefined
    observers.clear()
  }
  registerManagedEffectCleanup(effectWithCleanup(update, undefined, undefined, undefined, release))

  return (key: U) => {
    if (!read || !getSignalSubscriber()) return equalityFn(key, read ? untrack(read) : current)

    const selector = observers.selector
    if (checkSelectors && selector && !(selector.flags & Flags.Running)) {
      if (pendingSelectors > 1 || selector.queuedPriority === undefined) checkSelectors(selector)
      runPendingSelector(selector)
      if (!read) return equalityFn(key, current)
    }
    const indexKey = !usesStrictEquality && Object.is(key, -0) ? negativeZeroKey : key
    let observer = observers.get(indexKey)
    if (!observer) {
      const selected = equalityFn(key, current)
      if (!read) return selected
      observer = registerKeyedSignal(new SelectorSignal(indexKey, observers, selected))
      if (!observer) return selected
    }
    return observer.signal()
  }
}
