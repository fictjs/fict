import { isAsyncPending } from './async-state'
import {
  disposeRegistration,
  EVENT_CLEANUPS,
  cleanupGaps,
  type CleanupEntry,
  type CleanupList,
  type EventSlot,
} from './cleanup-list'
import { enterRootGuard, exitRootGuard } from './cycle-guard'
import { getSafeDevtoolsHook as getDevtoolsHook } from './devtools'
import type { RenderNamespaceContext } from './dom-namespace'
import { runOutsideComponentRender } from './render-phase'
import { tryRollback } from './rollback'
import {
  activeSub,
  setActiveSub,
  untrack,
  withCleanupView,
  type EffectNode,
  type ReactiveNode,
} from './signal'
import type { Cleanup, ErrorInfo, SuspenseToken } from './types'

// Create the whole inspector behind the compile-time flag. Production
// roots need neither an ID table nor a proxy for optional hook methods.
const development = (
  typeof __DEV__ !== 'undefined'
    ? __DEV__
    : typeof process !== 'undefined' && process.env?.NODE_ENV !== 'production'
)
  ? /* @__PURE__ */ createRootDiagnostics()
  : undefined

type LifecycleFn = () => void | Cleanup
type MountPhase = 'flushing' | 'mounted'
const ROOT_MOUNT_PHASE = /* @__PURE__ */ Symbol('fict:root-mount-phase')

export interface RootContext {
  [EVENT_CLEANUPS]?: EventSlot | undefined
  [ROOT_MOUNT_PHASE]?: MountPhase | undefined
  parent?: RootContext | undefined
  ownerDocument?: Document | undefined
  renderNamespace?: RenderNamespaceContext | undefined
  onMountCallbacks?: LifecycleFn[]
  /** The rank of the effects that belong to this root. */
  rank?: number
  /** true until a deferred branch actually assigns a ref. */
  deferredRefAssignments?: true | LifecycleFn[] | undefined
  cleanups: CleanupEntry[]
  destroyCallbacks?: Cleanup[]
  errorHandlers?: ErrorHandler[]
  suspenseHandlers?: SuspenseHandler[]
  suspended?: boolean
  graphSuspended?: boolean
  mountBoundary?: MountBoundary
  /** Only set when abandoning a failed tree, never on a normal disposal. */
  rollingBack?: boolean
  destroying?: boolean
  destroyed?: boolean
}

// Descendant roots share their mount boundary. Its predicate must not keep
// the owning VNode, props or DOM alive after the instance is disposed.
export const deferMount = () => true
export const allowMount = () => false

export interface MountBoundary {
  parent?: MountBoundary | undefined
  deferred?: Set<RootContext> | undefined
  shouldDefer: () => boolean
}

/** Prefer the eventual host document over an inert template contents document. */
export function resolveParentOwnerDocument(
  parent: Node | null | undefined,
  fallback: Document,
): Document {
  const owner = parent?.nodeType === 9 ? (parent as Document) : parent?.ownerDocument
  if (!owner) return fallback
  return owner.defaultView == null && fallback.defaultView != null ? fallback : owner
}

export interface CreateRootOptions {
  inherit?: boolean
}

type ErrorHandler = (err: unknown, info?: ErrorInfo) => boolean | void
type SuspenseHandler = (token: SuspenseToken | PromiseLike<unknown>) => boolean | void

// Internal consumers read the live binding. Capture it in a local when
// an operation must keep its owner across callbacks or nested renders.
export let currentRoot: RootContext | undefined
export interface EffectCleanupScope {
  cleanups: CleanupEntry[] | undefined
  rank?: number
}

let currentEffectCleanups: EffectCleanupScope | undefined
let currentEffectCleanupOwner: ReactiveNode | undefined
let currentEffectCleanupRoot: RootContext | undefined

function createRootDiagnostics() {
  const ids = new WeakMap<RootContext, number>()
  let nextId = 0
  return {
    register(root: RootContext) {
      const hook = getDevtoolsHook()
      if (!hook?.registerRoot) return
      const id = ++nextId
      ids.set(root, id)
      hook.registerRoot(id)
    },
    dispose(root: RootContext) {
      const id = ids.get(root)
      if (id === undefined) return
      getDevtoolsHook()?.disposeRoot?.(id)
      ids.delete(root)
    },
    suspend(root: RootContext) {
      const id = ids.get(root)
      if (id !== undefined) getDevtoolsHook()?.rootSuspend?.(id, true)
    },
  }
}

// Keep the initial suspension flag on the prototype. A constructor lets
// the engine allocate roots with that prototype from the start, including
// a slot for listeners that attach after mount.
const LifecycleRoot = /* @__PURE__ */ (() => {
  class LifecycleRoot implements RootContext {
    declare suspended: boolean
    cleanups: CleanupEntry[] = []
    destroying = false
    destroyed = false;
    [ROOT_MOUNT_PHASE]: MountPhase | undefined = undefined;
    [EVENT_CLEANUPS]: EventSlot | undefined = undefined

    constructor(
      public parent: RootContext | undefined,
      public ownerDocument: Document | undefined,
      public renderNamespace: RenderNamespaceContext | undefined,
    ) {}
  }

  LifecycleRoot.prototype.suspended = false
  return LifecycleRoot
})()

// Only descendants that inherit a mount boundary need its extra slot.
class BoundaryRoot extends LifecycleRoot {
  constructor(
    parent: RootContext,
    ownerDocument: Document | undefined,
    renderNamespace: RenderNamespaceContext | undefined,
    public mountBoundary: MountBoundary,
  ) {
    super(parent, ownerDocument, renderNamespace)
  }
}

export function createRootContext(parent?: RootContext): RootContext {
  const ownerDocument = parent?.ownerDocument
  const renderNamespace = parent?.renderNamespace
  const root: RootContext = parent?.mountBoundary
    ? new BoundaryRoot(parent, ownerDocument, renderNamespace, parent.mountBoundary)
    : new LifecycleRoot(parent, ownerDocument, renderNamespace)
  const rank = inheritedRank(parent)
  if (rank) root.rank = rank
  development?.register(root)
  return root
}

/**
 * Content that a post effect creates runs in its rank and not with the other
 * bindings. The effect can then dispose the content before that updates.
 */
export function inheritedRank(root = currentRoot): number {
  return currentEffectCleanups?.rank || root?.rank || 0
}

export function pushRoot(root: RootContext): RootContext | undefined {
  if (!enterRootGuard(root)) {
    throw new Error('[fict] cycle protection triggered: root-reentry')
  }
  const prev = currentRoot
  currentRoot = root
  return prev
}

export function getCurrentRoot(): RootContext | undefined {
  return currentRoot
}

export function popRoot(prev: RootContext | undefined): void {
  if (currentRoot) {
    exitRootGuard(currentRoot)
  }
  currentRoot = prev
}

// Keep mount phases and deferred order even in bundles that never queue a
// callback. A later registration on an already mounted root must run at once.
let runMount: typeof runMountCallbacks | undefined

export function onMount(fn: LifecycleFn): void {
  const root = currentRoot
  if (root) {
    if (root.destroying || root.destroyed) return
    runMount ??= runMountCallbacks
    ;(root.onMountCallbacks ||= []).push(fn)
    if (root[ROOT_MOUNT_PHASE] === 'mounted') flushOnMount(root)
    return
  }
  runLifecycle(fn)
}

export function onDestroy(fn: LifecycleFn): void {
  if (currentRoot) {
    const cleanup = () => runLifecycle(fn)
    if (currentRoot.destroyed) runCleanupList([cleanup], currentRoot)
    else (currentRoot.destroyCallbacks ??= []).push(cleanup)
    return
  }
  runLifecycle(fn)
}

export function onCleanup(fn: Cleanup): void {
  registerEffectCleanup(fn)
}

export function flushOnMount(root: RootContext): void {
  if (root.destroying || root.destroyed) {
    if (runMount && root.onMountCallbacks) root.onMountCallbacks.length = 0
    return
  }
  let boundary = root.mountBoundary
  while (boundary) {
    if (boundary.shouldDefer()) {
      ;(boundary.deferred ??= new Set()).add(root)
      return
    }
    boundary = boundary.parent
  }
  if (runMount) {
    if (root[ROOT_MOUNT_PHASE] === 'flushing') return
    const cbs = root.onMountCallbacks
    if (cbs?.length) return runMount(root, cbs)
  }
  root[ROOT_MOUNT_PHASE] = 'mounted'
}

function runMountCallbacks(root: RootContext, cbs: LifecycleFn[]): void {
  root[ROOT_MOUNT_PHASE] = 'flushing'
  try {
    withRootContext(root, () => {
      for (let i = 0; i < cbs.length; i++) {
        const cleanup = runOutsideComponentRender(untrack<void | Cleanup>, cbs[i]!)
        if (typeof cleanup === 'function') {
          if (root.destroying || root.destroyed) untrack(cleanup)
          else root.cleanups.push(cleanup)
        }
      }
    })
  } finally {
    cbs.length = 0
    if (!root.destroying && !root.destroyed) root[ROOT_MOUNT_PHASE] = 'mounted'
  }
}

export function flushDeferredMounts(boundary: MountBoundary): void {
  const roots = boundary.deferred
  if (!roots) return
  // Detach the batch before callbacks can enqueue more work.
  boundary.deferred = undefined
  for (const root of roots) {
    try {
      flushOnMount(root)
    } catch (error) {
      if (!handleError(error, { source: 'render' }, root)) throw error
    }
  }
}

// Conditional branches defer refs even when they never assign one. Keep
// the pending state on the root and allocate a queue on the first write.
let refDeferralsUsed = false

export function deferRootRefAssignments(root: RootContext): void {
  refDeferralsUsed = true
  root.deferredRefAssignments = true
}

export function queueDeferredRefAssignment(fn: LifecycleFn): boolean {
  const root = currentRoot
  if (!root?.deferredRefAssignments) return false
  const pending = root.deferredRefAssignments
  if (pending === true) root.deferredRefAssignments = [fn]
  else pending.push(fn)
  return true
}

export function flushDeferredRefAssignments(root: RootContext): void {
  const cbs = root.deferredRefAssignments
  root.deferredRefAssignments = undefined
  if (!cbs || cbs === true) return
  withRootContext(root, () => {
    for (let i = 0; i < cbs.length; i++) {
      cbs[i]?.()
    }
  })
}

// Shared graph callbacks take a node without capturing it in a new
// closure. User callbacks still receive their original argument list.
export function withRootContext<T, A extends unknown[]>(
  root: RootContext | undefined,
  fn: (...args: A) => T,
  ...args: A
): T {
  const prevRoot = currentRoot
  currentRoot = root
  try {
    return fn(...args)
  } finally {
    currentRoot = prevRoot
  }
}

export function registerRootCleanup(fn: CleanupEntry): void {
  if (currentRoot) {
    // A synchronous callback can destroy its owner before a newly created
    // effect registers its disposer. Never append work to a terminal root.
    if (currentRoot.destroyed) runCleanupList([fn], currentRoot)
    else currentRoot.cleanups.push(fn)
  }
}

export function clearRoot(root: RootContext): void {
  try {
    runCleanupList(root.cleanups, root)
  } finally {
    // A root can be queued at more than one level of a nested boundary.
    // Cancel pending mounts without retaining a cleanup per deferral.
    for (let boundary = root.mountBoundary; boundary; boundary = boundary.parent) {
      boundary.deferred?.delete(root)
    }
    if (runMount && root.onMountCallbacks) {
      root.onMountCallbacks.length = 0
    }
  }
}

export function destroyRoot(root: RootContext): void {
  if (root.destroying || root.destroyed) return
  root.destroying = true
  let error: unknown
  let didThrow = false
  try {
    do {
      try {
        clearRoot(root)
      } catch (err) {
        if (!didThrow) {
          error = err
          didThrow = true
        }
      }

      try {
        if (root.destroyCallbacks) runCleanupList(root.destroyCallbacks, root)
      } catch (err) {
        if (!didThrow) {
          error = err
          didThrow = true
        }
      }
    } while (root.cleanups.length > 0 || root.destroyCallbacks?.length)
  } finally {
    if (runMount && root.onMountCallbacks) {
      root.onMountCallbacks.length = 0
    }
    // Client bundles without conditional branches can drop this check.
    if (refDeferralsUsed && root.deferredRefAssignments) {
      if (root.deferredRefAssignments !== true) root.deferredRefAssignments.length = 0
      root.deferredRefAssignments = undefined
    }
    if (dispatchError && root.errorHandlers) {
      root.errorHandlers.length = 0
    }
    if (dispatchSuspense && root.suspenseHandlers) {
      root.suspenseHandlers.length = 0
    }
    try {
      development?.dispose(root)
    } finally {
      root.destroying = false
      root.destroyed = true
    }
  }

  if (didThrow) throw error
}

/**
 * Keep the root of an expression with a text or empty value. The view of `{users.read(id).data}`
 * changes the text later, so what the expression created lives until the next value. That value
 * is ready before `previous` ends, and a request that both need goes on.
 */
export function replaceValueRoot(
  previous: RootContext | null,
  root: RootContext | null,
): RootContext | null {
  const next = root?.cleanups.length ? root : null
  try {
    if (root && !next) destroyRoot(root)
  } finally {
    if (previous) destroyRoot(previous)
  }
  return next
}

/** An expression that waits for its request keeps it until the next evaluation. */
export function rejectValueRoot(
  previous: RootContext | null,
  root: RootContext,
  error: unknown,
  disposed: boolean,
): RootContext | null {
  if (!disposed && isAsyncPending(error)) return replaceValueRoot(previous, root)
  root.rollingBack = true
  tryRollback(destroyRoot, root)
  return previous
}

export function rollbackRootInitialization(root: RootContext): void {
  root.rollingBack = true
  tryRollback(destroyRoot, root, '[fict] Failed to roll back root initialization.')
}

export function createRoot<T>(
  fn: () => T,
  options?: CreateRootOptions,
): { dispose: () => void; value: T } {
  const parent = options?.inherit ? currentRoot : undefined
  const root = createRootContext(parent)
  const prev = pushRoot(root)
  let value: T
  try {
    try {
      value = untrack(fn)
    } finally {
      popRoot(prev)
    }
    flushOnMount(root)
    let owner: RootContext | undefined = root
    return {
      dispose: () => {
        if (!owner) return
        const current = owner
        owner = undefined
        destroyRoot(current)
      },
      value,
    }
  } catch (error) {
    rollbackRootInitialization(root)
    throw error
  }
}

export function withEffectCleanups<T, S extends EffectCleanupScope>(
  bucket: S,
  fn: (scope: S, value: unknown) => T,
  value: unknown,
): T {
  const prev = currentEffectCleanups
  const prevOwner = currentEffectCleanupOwner
  const prevRoot = currentEffectCleanupRoot
  currentEffectCleanups = bucket
  currentEffectCleanupOwner = activeSub
  currentEffectCleanupRoot = currentRoot
  try {
    return fn(bucket, value)
  } finally {
    currentEffectCleanups = prev
    currentEffectCleanupOwner = prevOwner
    currentEffectCleanupRoot = prevRoot
  }
}

/** Attach only effects created in the same reactive owner and root. */
export function registerManagedEffectCleanup(fn: CleanupEntry): EffectCleanupScope | undefined {
  if (
    currentEffectCleanups &&
    currentEffectCleanupOwner === activeSub &&
    currentEffectCleanupRoot === currentRoot
  ) {
    const list = (currentEffectCleanups.cleanups ??= [])
    list.push(fn)
    return currentEffectCleanups
  }
  registerRootCleanup(fn)
  return currentRoot?.destroyed ? undefined : currentRoot
}

export function registerEffectCleanup(fn: CleanupEntry): EffectCleanupScope | undefined {
  if (currentEffectCleanups && currentEffectCleanupRoot === currentRoot) {
    ;(currentEffectCleanups.cleanups ??= []).push(fn)
    return currentEffectCleanups
  }
  registerRootCleanup(fn)
  return currentRoot?.destroyed ? undefined : currentRoot
}

// Defer reporting until both tracking and the caller's render phase are
// restored. Only the exceptional path needs a box, since even undefined
// can be thrown and the first failure must survive subsequent callbacks.
function drainCleanups(list: CleanupList): { error: unknown } | undefined {
  const prevSub = setActiveSub(undefined)
  let failure: { error: unknown } | undefined
  try {
    while (list.length > 0) {
      try {
        const entry = list.pop()
        if (typeof entry === 'function') entry()
        else entry?.[disposeRegistration]()
      } catch (error) {
        failure ??= { error }
      }
    }
    // A drained root may stay live. Popping alone can keep a large array
    // and its position index. Release both before an error handler can
    // register work for the next pass.
    list.length = 0
    if (list[cleanupGaps]) list[cleanupGaps] = undefined
    return failure
  } finally {
    setActiveSub(prevSub)
  }
}

/** The effect whose cleanups these are, if any, decides what they read. */
export function runCleanupList(
  list: CleanupEntry[],
  root?: RootContext,
  effect?: EffectNode,
): void {
  if (list.length === 0) return
  const prevEffectCleanups = currentEffectCleanups
  const prevRoot = currentRoot
  // Disposal can happen inside another effect's body. New cleanup registered
  // by a teardown belongs to the root being drained, not that caller's bucket.
  currentEffectCleanups = undefined
  currentRoot = root
  try {
    const failure = runOutsideComponentRender(withCleanupView, effect, drainCleanups, list)
    if (failure && !handleError(failure.error, { source: 'cleanup' }, root)) {
      throw failure.error
    }
  } finally {
    currentRoot = prevRoot
    currentEffectCleanups = prevEffectCleanups
  }
}

function runLifecycle(fn: LifecycleFn): void {
  const cleanup = runOutsideComponentRender(fn)
  if (typeof cleanup === 'function') {
    runOutsideComponentRender(cleanup)
  }
}

// Lists live on roots. Only keep the two shared dispatch functions
// reachable when the application installs the corresponding boundary.
let dispatchError: typeof notifyErrorHandlers | undefined
let dispatchSuspense: typeof notifySuspenseHandlers | undefined

export function registerErrorHandler(fn: ErrorHandler): void {
  if (!currentRoot) {
    const message = development ? 'Needs root' : 'FICT:E_ROOT_HANDLER'
    throw new Error(message)
  }
  dispatchError ??= notifyErrorHandlers
  if (!currentRoot.errorHandlers) {
    currentRoot.errorHandlers = []
  }
  currentRoot.errorHandlers.push(fn)
}

export function registerSuspenseHandler(fn: SuspenseHandler): void {
  if (!currentRoot) {
    const message = development ? 'Needs root' : 'FICT:E_ROOT_SUSPENSE'
    throw new Error(message)
  }
  dispatchSuspense ??= notifySuspenseHandlers
  if (!currentRoot.suspenseHandlers) {
    currentRoot.suspenseHandlers = []
  }
  currentRoot.suspenseHandlers.push(fn)
}

export function handleError(err: unknown, info?: ErrorInfo, startRoot?: RootContext): boolean {
  return dispatchError?.(err, info, startRoot) ?? false
}

function notifyErrorHandlers(err: unknown, info?: ErrorInfo, startRoot?: RootContext): boolean {
  let root: RootContext | undefined = startRoot ?? currentRoot
  let error = err
  let handlerFailed = false
  while (root) {
    const handlers = root.errorHandlers
    if (handlers && handlers.length) {
      for (let i = handlers.length - 1; i >= 0; i--) {
        const handler = handlers[i]!
        try {
          const handled = handler(error, info)
          if (handled !== false) {
            return true
          }
        } catch (nextErr) {
          error = nextErr
          handlerFailed = true
        }
      }
    }
    // Local handlers may handle their own cleanup. An ancestor must see
    // the original rejection before it decides whether to render a fallback.
    // Leave secondary errors to the rollback diagnostic for this subtree.
    if (info?.source === 'cleanup' && root.rollingBack && !root.destroyed) break
    root = root.parent
  }
  // A boundary which fails while handling an error replaces the original
  // failure. Preserve that fallback/onError exception when no outer boundary
  // accepts it instead of making callers rethrow the stale original error.
  if (handlerFailed) throw error
  // With no handler failure, the caller (e.g., runCleanupList) can decide
  // whether to rethrow the original error from this boolean result.
  return false
}

export function handleSuspend(
  token: SuspenseToken | PromiseLike<unknown>,
  startRoot?: RootContext,
): boolean {
  return dispatchSuspense?.(token, startRoot) ?? false
}

function notifySuspenseHandlers(
  token: SuspenseToken | PromiseLike<unknown>,
  startRoot?: RootContext,
): boolean {
  let root: RootContext | undefined = startRoot ?? currentRoot
  const originRoot = root // Preserve reference to set suspended flag on success
  while (root) {
    const handlers = root.suspenseHandlers
    if (handlers && handlers.length) {
      for (let i = handlers.length - 1; i >= 0; i--) {
        const handler = handlers[i]!
        const handled = handler(token)
        if (handled !== false) {
          // Only set suspended = true when a handler actually handles the token
          if (originRoot) {
            originRoot.graphSuspended =
              isAsyncPending(token) && (!originRoot.suspended || originRoot.graphSuspended === true)
            originRoot.suspended = true
            development?.suspend(originRoot)
          }
          return true
        }
      }
    }
    root = root.parent
  }
  return false
}
