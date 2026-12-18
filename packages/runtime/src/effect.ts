import { isAsyncPending } from './async-state'
import { unregisterCleanup, disposeRegistration } from './cleanup-list'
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
  disposeEffectNode,
  isAsyncRejection,
  type EffectNode,
  type EffectOptions,
} from './signal'
import type { Cleanup } from './types'

/**
 * Effect callback run synchronously; async callbacks are not tracked after the first await.
 * TypeScript will reject `async () => {}` here—split async work or read signals before awaiting.
 */
export type Effect = () => void | Cleanup

const noopCleanup = () => {}

function handleEffectFailure(err: unknown, root: RootContext | undefined): void {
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
type Write<T, S> = (target: S, value: T) => void

interface ManagedEffect<T, S = never> extends EffectNode, EffectCleanupScope {
  // Prepared DOM bindings use the otherwise empty effect slot for their target.
  body: Effect | S
  read: (() => T) | undefined
  commit: Commit<T> | Write<T, S> | undefined
  value: T | undefined
}

function drain(this: EffectNode & EffectCleanupScope): void {
  const pending = this.cleanups
  this.cleanups = undefined
  if (pending) runCleanupList(pending, this.root)
}

function prepareRun<T>(this: ManagedEffect<T>): boolean {
  if (!this.onDispose) return false
  const read = this.read!
  try {
    this.value = read()
    return true
  } catch (err) {
    handleEffectFailure(err, this.root)
    return false
  }
}

function commitRun<T, S>(node: ManagedEffect<T, S>): void {
  // User callbacks are ordinary function calls. Never expose the graph node
  // as their receiver or pass the prepared value to a plain effect.
  const { body, commit } = node
  try {
    if (commit && body !== noopCleanup) {
      ;(commit as Write<T, S>)(body as S, node.value as T)
      return
    }
    const cleanup = commit ? (commit as Commit<T>)(node.value as T) : (body as Effect)()
    if (typeof cleanup === 'function') (node.cleanups ??= []).push(cleanup)
  } catch (err) {
    handleEffectFailure(err, node.root)
  } finally {
    node.value = undefined
  }
}

function run<T>(this: ManagedEffect<T>): void {
  if (!this.onDispose) return
  try {
    withEffectCleanups(this, commitRun)
  } finally {
    // Self-disposal can be followed by a late cleanup returned by the body.
    if (!this.onDispose) drain.call(this)
  }
}

function createManagedEffect<T = void, S = never>(
  fn: Effect | S,
  options?: EffectOptions,
  releaseUnobserved = false,
  prepare?: () => T,
  commit?: Commit<T> | Write<T, S>,
): () => void {
  const node: ManagedEffect<T, S> = {
    fn: run,
    prepare: prepare ? prepareRun : undefined,
    runCleanup: drain,
    onDispose: drain,
    root: getCurrentRoot(),
    flags: 0,
    disposed: false,
    deps: undefined,
    depsTail: undefined,
    subs: undefined,
    cleanups: undefined,
    body: fn,
    read: prepare,
    commit,
    value: undefined,
  }
  if (!startEffect(node, options, releaseUnobserved ? node : undefined, true) || node.disposed) {
    return noopCleanup
  }
  return ownEffect(node)
}

interface EffectRegistration {
  node: (EffectNode & EffectCleanupScope) | undefined
  owner: EffectCleanupScope | undefined
  index: number
  [disposeRegistration]: typeof stopEffect
}

function ownEffect(node: EffectNode & EffectCleanupScope): Cleanup {
  const stop: EffectRegistration = {
    node,
    owner: undefined,
    index: 0,
    [disposeRegistration]: stopEffect,
  }
  node.onDispose = stop
  const owner = registerManagedEffectCleanup(stop)
  if (owner && stop.node) {
    stop.owner = owner
    stop.index = owner.cleanups!.length - 1
  }
  // The caller may retain this handle. The graph and the cleanup list only
  // need the same revocable record, not the bound function.
  return stopEffect.bind(stop)
}

// Clear both links even when the caller retains the manual disposer.
function stopEffect(this: EffectRegistration): void {
  const current = this.node
  if (!current) return
  const list = this.owner?.cleanups
  if (list && !current.root?.destroying) unregisterCleanup(list, this.index, this)
  this.owner = undefined
  current.onDispose = undefined
  try {
    drain.call(current)
  } finally {
    this.node = undefined
    if (!current.disposed) disposeEffectNode(current)
  }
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
): () => void {
  // Keep preparation and commit in the managed owner without allocating a
  // separate value cell and two forwarding closures for every DOM binding.
  return createManagedEffect<T>(noopCleanup, options, true, prepare, commit)
}

/** Share a DOM writer without allocating a forwarding closure per binding. */
export function createTargetBinding<T, S extends object>(
  prepare: () => T,
  target: S,
  write: Write<T, S>,
): Cleanup {
  return createManagedEffect<T, S>(target, undefined, true, prepare, write)
}

/** Internal views which prepare their own roots/DOM before committing them. */
export function createRenderTransaction(fn: Effect): () => void {
  return createManagedEffect(fn, undefined, true, noopCleanup)
}
