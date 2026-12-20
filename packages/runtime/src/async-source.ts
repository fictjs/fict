import { AsyncState, readAsyncSnapshot, type AsyncSnapshot } from './async-state'
import { unregisterCleanup } from './cleanup-list'
import { registerEffectCleanup, withRootContext, type EffectCleanupScope } from './lifecycle'
import { createMemo } from './memo'
import { createAsyncGraphNode, isRunningCleanup, registerAsyncRead } from './signal'
import { withTransitionContext } from './transition-scope'

/** Internal async graph source for cache/query policies that own their transport. */
export interface AsyncSource<T> {
  /** Associate temporary work with its caller until completion or teardown. */
  ownCleanup?(release: () => void): () => void
  read(): T
  state(): AsyncSnapshot<T>
  peek(): AsyncSnapshot<T>
  trackTransitions(): (() => void) | undefined
  /** Pure, lazily evaluated projection with ordinary equality suppression. */
  derive<U>(fn: () => U): () => U
  begin(retainValue?: boolean): number
  resolve(generation: number, value: T): boolean
  reject(generation: number, error: unknown): boolean
  dispose(): void
}

// Prefetch may settle long before the caller is destroyed. Register it
// exactly like onCleanup (including untracked calls inside effects), then
// release both the ownership slot and the callback on either exit path.
function ownCleanup(fn: () => void): () => void {
  let pending: (() => void) | undefined = fn
  let owner: EffectCleanupScope | undefined
  let index = -1
  function finish(): void {
    const release = pending
    if (!release) return
    pending = undefined
    if (owner?.cleanups) unregisterCleanup(owner.cleanups, index, finish)
    owner = undefined
    release()
  }
  // Registering on a destroyed root can synchronously run finish.
  owner = registerEffectCleanup(finish)
  if (owner) index = owner.cleanups!.length - 1
  return finish
}

/**
 * One graph node, sharing the readiness/generation protocol with async memos.
 * The cache explicitly owns this source; a reader's root must not dispose an
 * entry shared by other readers. Policy code cancels transport on eviction.
 */
export function __fictCreateAsyncSource<T>(): AsyncSource<T> {
  // The cache's readers own readiness leases; transport can outlive them.
  const state = new AsyncState<T>(false)
  const node = withRootContext(undefined, () =>
    createAsyncGraphNode(
      () => state.snapshot,
      publish => {
        state.dispose()
        publish(state.snapshot)
      },
      error => {
        throw error
      },
    ),
  )
  const read = () => {
    const snapshot = node.read()
    registerAsyncRead(read, snapshot)
    return readAsyncSnapshot(snapshot)
  }
  const publish = (accepted: boolean) => {
    if (accepted) withTransitionContext(state.transitionContext, () => node.publish(state.snapshot))
    return accepted
  }
  return {
    ownCleanup,
    read,
    state: node.read,
    peek: () => state.snapshot,
    trackTransitions: () => state.trackTransitions(true),
    derive: fn => {
      const projection = withRootContext(undefined, () => createMemo(fn))
      // These are pure snapshot projections. A first read during cleanup must
      // not return an uninitialized memo slot; node.read supplies that flush's
      // stored snapshot without running a producer or establishing new inputs.
      return () => (isRunningCleanup() ? fn() : projection())
    },
    begin: retainValue => {
      const token = state.begin(retainValue)
      node.publish(state.snapshot)
      return token.generation
    },
    resolve: (generation, value) => publish(state.publish(generation, value)),
    reject: (generation, error) => publish(state.reject(generation, error)),
    dispose: node.dispose,
  }
}
