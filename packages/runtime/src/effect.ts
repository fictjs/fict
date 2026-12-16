import { isAsyncPending } from './async-state'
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
interface ManagedEffect<T> extends EffectNode, EffectCleanupScope {
  body: Effect
  read: (() => T) | undefined
  commit: ((value: T) => void | Cleanup) | undefined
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

function commitRun<T>(node: ManagedEffect<T>): void {
  // User callbacks are ordinary function calls. Never expose the graph node
  // as their receiver or pass the prepared value to a plain effect.
  const { body, commit } = node
  try {
    const cleanup = commit ? commit(node.value as T) : body()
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

function createManagedEffect<T = void>(
  fn: Effect,
  options?: EffectOptions,
  releaseUnobserved = false,
  prepare?: () => T,
  commit?: (value: T) => void | Cleanup,
): () => void {
  const node: ManagedEffect<T> = {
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
    subsTail: undefined,
    __id: undefined,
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

// Root disposal pops from the end. For out-of-order stops, compact only
// after half the entries are empty, preserving order and amortized linear work.
// Only lists with holes and callbacks moved by compaction need bookkeeping.
const vacant = () => {}
const gaps = Symbol('fict:cleanup-gaps')
type CleanupList = Cleanup[] & {
  [gaps]?: { count: number; moved?: WeakMap<Cleanup, number> }
}

function unregister(list: CleanupList, index: number, stop: Cleanup): void {
  const state = list[gaps]
  if (list[index] !== stop) {
    const position = state?.moved?.get(stop)
    if (position === undefined || list[position] !== stop) return
    index = position
  }
  if (!state && index === list.length - 1) {
    list.pop()
    return
  }
  const slots = (list[gaps] ??= { count: 0 })
  list[index] = vacant
  slots.count++
  while (list[list.length - 1] === vacant) {
    list.pop()
    slots.count--
  }
  if (slots.count > 0 && slots.count * 2 >= list.length) {
    const moved = (slots.moved ??= new WeakMap())
    let next = 0
    for (const entry of list) {
      if (entry === vacant) continue
      moved.set(entry, next)
      list[next++] = entry
    }
    list.length = next
    slots.count = 0
  }
}

// The caller can keep a disposer long after its lifetime ends. Clear both
// references on every exit path, including graph disposal and failed cleanup.
function ownEffect(effect: EffectNode & EffectCleanupScope): Cleanup {
  let node: typeof effect | undefined = effect
  let list: Cleanup[] | undefined
  let index: number
  const teardown = () => {
    if (!node) return
    const current = node
    // A destroying root is already draining the complete list.
    if (list && !current.root?.destroying) unregister(list, index, teardown)
    list = undefined
    current.onDispose = undefined
    try {
      drain.call(current)
    } finally {
      node = undefined
      if (!current.disposed) disposeEffectNode(current)
    }
  }
  effect.onDispose = teardown
  list = registerManagedEffectCleanup(teardown)
  if (list) index = list.length - 1
  return teardown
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
  return createManagedEffect(noopCleanup, options, true, prepare, commit)
}

/** Internal views which prepare their own roots/DOM before committing them. */
export function createRenderTransaction(fn: Effect): () => void {
  return createManagedEffect(fn, undefined, true, noopCleanup)
}
