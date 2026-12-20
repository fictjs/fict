import { createEffect } from './effect'
import { currentRoot, registerRootCleanup, withRootContext } from './lifecycle'
import {
  enableTransitionTracking,
  setTransitionContext,
  signal,
  scheduleFlush,
  untrack,
} from './signal'
import {
  captureTransitionContext,
  TransitionScope,
  withTransitionContext,
} from './transition-scope'

// ============================================================================
// startTransition - Mark updates as low priority
// ============================================================================

/**
 * Execute a function with low-priority scheduling.
 * Updates triggered inside the callback will be processed after any high-priority updates.
 * This keeps the UI responsive during expensive operations.
 *
 * @param fn - The function to execute in transition context
 *
 * @example
 * ```tsx
 * const handleInput = (e) => {
 *   query = e.target.value  // High priority: immediate
 *   startTransition(() => {
 *     // Low priority: processed after high priority updates
 *     filteredItems = allItems.filter(x => x.includes(query))
 *   })
 * }
 * ```
 */
export function startTransition(fn: () => void): void {
  const prev = setTransitionContext(true)
  try {
    fn()
  } finally {
    setTransitionContext(prev)
    scheduleFlush()
  }
}

// ============================================================================
// useTransition - Hook for managing transition state
// ============================================================================

interface TransitionTask {
  scope: TransitionScope | undefined
}

// Once the callback has returned, only readiness belongs to the scope.
// Keep the callback and its return value out of the finish closure.
function runTransitionTask(
  scope: TransitionScope,
  owner: typeof currentRoot,
  fn: () => void | PromiseLike<unknown>,
): Promise<unknown> | undefined {
  let result!: void | PromiseLike<unknown>
  const context = new Set(captureTransitionContext())
  context.add(scope)
  withTransitionContext(context, () =>
    startTransition(() => {
      result = withRootContext(owner ?? currentRoot, fn)
    }),
  )

  if (result instanceof Promise) return Promise.resolve(result)
  // A thenable may expose a one-shot getter. Capture its method once,
  // retaining the receiver and normal asynchronous Promise assimilation.
  const then = result?.then
  if (typeof then === 'function') {
    return Promise.resolve({
      then: (...args: unknown[]) => Reflect.apply(then, result, args),
    })
  }
  return undefined
}

function reportTransitionFailure(error: unknown): void {
  if (typeof console !== 'undefined' && typeof console.error === 'function') {
    console.error('[fict/transition] Async transition failed.', error)
  }
}

// The returned promise can outlive cancellation. Its reactions must not
// capture start's callback, owner or the rest of the transition context.
function watchTransitionTask(this: TransitionTask, promise: Promise<unknown>): void {
  void promise.catch(reportTransitionFailure).finally(() => this.scope?.close())
}

/**
 * Returns transition readiness and a function for starting low-priority updates.
 * Pending includes registered downstream async graph work and a returned Promise.
 * Native await/timer continuations do not implicitly inherit the callback context.
 *
 * @returns A tuple of [isPending accessor, startTransition function]
 *
 * @example
 * ```tsx
 * function SearchComponent() {
 *   let query = $state('')
 *   const [isPending, start] = useTransition()
 *
 *   const handleChange = (e) => {
 *     query = e.target.value
 *     start(() => {
 *       // Expensive filtering happens in low priority
 *       filteredResults = expensiveFilter(allData, query)
 *     })
 *   }
 *
 *   return (
 *     <>
 *       <input value={query} onInput={handleChange} />
 *       {isPending() && <Spinner />}
 *       <Results items={filteredResults} />
 *     </>
 *   )
 * }
 * ```
 */
export function useTransition(): [() => boolean, (fn: () => void | PromiseLike<unknown>) => void] {
  enableTransitionTracking()
  const pending = signal(false)
  let owner = currentRoot
  const scopes = new Set<TransitionScope>()
  let disposed = false
  let pendingCount = 0

  registerRootCleanup(() => {
    disposed = true
    owner = undefined
    for (const scope of scopes) scope.cancel()
    scopes.clear()
  })

  const beginPending = () => {
    pendingCount += 1
    if (pendingCount === 1) {
      pending(true)
    }
  }

  const endPending = () => {
    if (pendingCount === 0) return
    pendingCount -= 1
    if (pendingCount === 0) {
      pending(false)
    }
  }

  const start = (fn: () => void | PromiseLike<unknown>) => {
    if (disposed) return
    let task: TransitionTask | undefined
    const scope = new TransitionScope(() => {
      if (task) task.scope = undefined
      scopes.delete(scope)
      endPending()
    })
    scopes.add(scope)
    try {
      // Publishing pending can synchronously dispose the owner. Register
      // the scope first so teardown balances it and suppresses the task.
      beginPending()
      if (disposed) return
      const promise = runTransitionTask(scope, owner, fn)
      if (promise) {
        // The callback or a thenable getter may already have disposed us.
        task = { scope: scope.active ? scope : undefined }
        watchTransitionTask.call(task, promise)
        return
      }
    } catch (error) {
      scope.cancel()
      throw error
    }

    // Keep pending true for at least one microtask so UI can observe it.
    if (typeof queueMicrotask === 'function') {
      queueMicrotask(() => scope.close())
    } else {
      Promise.resolve().then(() => scope.close())
    }
  }

  return [() => pending(), start]
}

// ============================================================================
// useDeferredValue - Defer value updates to low priority
// ============================================================================

/**
 * Creates a deferred version of a value that updates with low priority.
 * The returned accessor will lag behind the source value during rapid updates,
 * allowing high-priority work to complete first.
 *
 * @param getValue - Accessor function that returns the source value
 * @returns Accessor function that returns the deferred value
 *
 * @example
 * ```tsx
 * function SearchResults({ query }) {
 *   const deferredQuery = useDeferredValue(() => query)
 *
 *   // deferredQuery lags behind query during rapid typing
 *   const results = expensiveSearch(deferredQuery())
 *
 *   return <ResultList items={results} />
 * }
 * ```
 */
export function useDeferredValue<T>(getValue: () => T): () => T {
  const deferredValue = signal(getValue())

  // Track source value changes and update deferred value in transition
  createEffect(() => {
    const newValue = getValue()
    // Use untrack to read current deferred value without creating a dependency
    // This prevents the effect from re-running when deferredValue changes
    const currentDeferred = untrack(() => deferredValue())
    if (currentDeferred !== newValue) {
      startTransition(() => {
        deferredValue(newValue)
      })
    }
  })

  return () => deferredValue()
}
