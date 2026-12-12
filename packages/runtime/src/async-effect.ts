import { createRenderBinding, type Effect } from './effect'
import {
  createRootContext,
  destroyRoot,
  flushOnMount,
  getCurrentRoot,
  onCleanup,
  onMount,
  registerManagedEffectCleanup,
  registerRootCleanup,
  withRootContext,
} from './lifecycle'
import { untrack, type EffectOptions } from './signal'

/**
 * Prepare a complete value before replacing the previous committed effect.
 * Preparation must be synchronous and pure. Read async computations there;
 * commit runs untracked and owns its returned cleanup and nested reactive work.
 */
export function createAsyncEffect<T>(
  prepare: () => T,
  commit: (value: T) => ReturnType<Effect>,
  options?: EffectOptions,
): () => void {
  const root = createRootContext(getCurrentRoot())
  const stop = () => destroyRoot(root)
  registerManagedEffectCleanup(stop)
  if (root.destroyed) return stop

  try {
    // Defer the initial commit's mounts until the owning render has mounted.
    // Later commits can flush immediately through the same root.
    onMount(() => flushOnMount(root))
    withRootContext(root, () =>
      untrack(() => {
        createRenderBinding(
          prepare,
          value => {
            const committed = createRootContext(root)
            try {
              withRootContext(committed, () =>
                untrack(() => {
                  const cleanup = commit(value)
                  if (typeof cleanup === 'function') registerRootCleanup(cleanup)
                }),
              )
              // Mount callbacks can synchronously dispose this effect. Attach
              // cleanup first so the rest of the mount queue is cancelled.
              onCleanup(() => destroyRoot(committed))
              onMount(() => flushOnMount(committed))
            } catch (error) {
              destroyRoot(committed)
              throw error
            }
          },
          options,
        )
      }),
    )
  } catch (error) {
    stop()
    throw error
  }
  return stop
}
