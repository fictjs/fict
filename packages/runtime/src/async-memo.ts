import {
  AsyncDisposedError,
  AsyncState,
  isAsyncPending,
  readAsyncSnapshot,
  type AsyncSnapshot,
} from './async-state'
import {
  createRootContext,
  destroyRoot,
  currentRoot,
  withRootContext,
  type RootContext,
} from './lifecycle'
import { createAsyncGraphNode, isAsyncRejection, registerAsyncRead, untrack } from './signal'
import { withTransitionContext } from './transition-scope'

export type AsyncContext<T> = { readonly signal: AbortSignal } & (
  | { readonly hasValue: false; readonly previous: undefined }
  | { readonly hasValue: true; readonly previous: T }
)

export interface AsyncMemoOptions {
  name?: string
  devToolsSource?: string
}

export interface AsyncMemo<T> {
  /** Read a current value; pending reads suspend and failed reads throw. */
  (): T
  /** Start or reconcile the computation and inspect its readiness. */
  state(): AsyncSnapshot<T>
  /** Explicitly allow a previous successful value while refreshing or failed. */
  latest(): T
  /** Restart with current inputs. */
  refresh(): void
  /** Permanently dispose this computation and cancel its transport. */
  dispose(): void
}

interface AsyncFlight<T> {
  generation: number
  controller: AbortController
  root: RootContext
  iterator?: AsyncIterator<T>
  iteratorDone: boolean
  iteratorReturned: boolean
  closed: boolean
}

// A transport can ignore abort and keep its reactions indefinitely. Keep
// those reactions outside the memo closure, with one detachable destination.
interface Subscription<U> {
  target: U | undefined
}

function detach<U>(sub: Subscription<U>): U | undefined {
  const target = sub.target
  sub.target = undefined
  return target
}

interface Reply<T> {
  resolve(value: T): void
  reject(error: unknown): void
}

function observe<T>(promise: Promise<T>, sub: Subscription<Reply<T>>): void {
  void promise.then(
    value => detach(sub)?.resolve(value),
    error => detach(sub)?.reject(error),
  )
}

interface Stream<T> {
  next(): PromiseLike<IteratorResult<T>>
  resume(result: IteratorResult<T>): boolean
  reject(error: unknown): void
}

// Consume the result outside the async frame. A local in the loop can
// retain the previous yield through the next await, even after disposal.
// Recheck the destination only after next() settles.
function resumeIterator<T>(sub: Subscription<Stream<T>>, result: IteratorResult<T>) {
  return sub.target?.resume(result)
}

// Use the detachable slot as the receiver so minifiers keep the driver
// outside the memo's closure even when there is just one call site.
async function driveIterator<T>(this: Subscription<Stream<T>>): Promise<void> {
  try {
    while (this.target) {
      if (!resumeIterator(this, await untrack(this.target.next))) return
    }
  } catch (error) {
    this.target?.reject(error)
  } finally {
    detach(this)
  }
}

// A producer can leave return() pending indefinitely. Its rejection handler
// must not capture the memo, even indirectly through a shared closure scope.
const ignoreReturnFailure = () => undefined

function returnIterator<T>(flight: AsyncFlight<T>): void {
  if (!flight.iterator || flight.iteratorDone || flight.iteratorReturned) return
  flight.iteratorReturned = true
  try {
    const result = flight.iterator.return?.()
    if (result) void Promise.resolve(result).catch(ignoreReturnFailure)
  } catch {
    // Teardown cannot resurrect a superseded transport or strand its owner.
  }
}

function closeFlight<T>(flight: AsyncFlight<T> | undefined): void {
  if (!flight || flight.closed) return
  flight.closed = true
  untrack(() => {
    try {
      flight.controller.abort()
    } finally {
      try {
        returnIterator(flight)
      } finally {
        destroyRoot(flight.root)
      }
    }
  })
}

/**
 * Explicit asynchronous computation. Only synchronous producer reads are tracked;
 * capture inputs before returning a Promise or entering an iterator continuation.
 * A root owns the node; outside a root, the caller must dispose it.
 */
export function createAsyncMemo<T, Previous = T>(
  produce: (context: AsyncContext<Previous>) => T | PromiseLike<T> | AsyncIterable<T>,
  options?: AsyncMemoOptions,
): AsyncMemo<T>
export function createAsyncMemo<T>(
  produce: (context: AsyncContext<T>) => T | PromiseLike<T> | AsyncIterable<T>,
  options?: AsyncMemoOptions,
): AsyncMemo<T> {
  const state = new AsyncState<T>()
  let owner = currentRoot
  let producer: typeof produce | undefined = produce
  let active: AsyncFlight<T> | undefined
  let evaluating = false
  let subscription: Subscription<unknown> | undefined

  const disconnect = () => {
    if (subscription) detach(subscription)
    subscription = undefined
  }

  const subscribe = <U>(generation: number, target: U): Subscription<U> => {
    const snapshot = state.snapshot
    if (snapshot.status === 'disposed' || generation !== snapshot.generation) {
      return { target: undefined }
    }
    const next = { target }
    subscription = next
    return next
  }

  const current = (flight: AsyncFlight<T>) => active === flight && !flight.closed

  const waitForInput = (error: unknown, generation: number, rejection = false): boolean => {
    if (rejection || !isAsyncPending(error)) return false
    observe(
      Promise.resolve(error),
      subscribe(generation, { resolve: node.invalidate, reject: node.invalidate }),
    )
    return true
  }

  const failInputs = (error: unknown, rejection = false): AsyncSnapshot<T> => {
    if (state.snapshot.status === 'disposed') return state.snapshot
    disconnect()
    const token = state.begin()
    const flight = active
    active = undefined
    try {
      closeFlight(flight)
    } catch (cleanupError) {
      error = cleanupError
    }
    if (!waitForInput(error, token.generation, rejection)) state.reject(token.generation, error)
    return state.snapshot
  }

  const settle = (flight: AsyncFlight<T>, change: () => boolean) => {
    if (!current(flight)) return
    // A source can change before its scheduled flush or before a Promise job.
    // Pull the actual input graph before accepting this generation's result.
    try {
      untrack(node.read)
    } catch (error) {
      if (current(flight)) node.publish(failInputs(error))
      return
    }
    if (current(flight) && change())
      withTransitionContext(state.transitionContext, () => node.publish(state.snapshot))
  }

  const stream = (flight: AsyncFlight<T>, advance: Stream<T>['next']) => {
    void driveIterator.call(
      subscribe<Stream<T>>(flight.generation, {
        next: advance,
        resume(result) {
          if (result === null || typeof result !== 'object')
            throw new TypeError('[fict] Invalid async iterator result.')
          if (result.done) {
            flight.iteratorDone = true
            settle(flight, () => state.complete(flight.generation))
            return false
          }
          settle(flight, () => state.publish(flight.generation, result.value, false))
          return true
        },
        reject(error) {
          settle(flight, () => state.reject(flight.generation, error))
          untrack(() => returnIterator(flight))
        },
      }),
    )
  }

  const evaluate = (): AsyncSnapshot<T> => {
    if (state.snapshot.status === 'disposed') return state.snapshot
    disconnect()
    const previous = state.snapshot
    const token = state.begin()
    const old = active
    const flight: AsyncFlight<T> = {
      generation: token.generation,
      controller: new AbortController(),
      root: createRootContext(owner),
      iteratorDone: false,
      iteratorReturned: false,
      closed: false,
    }
    active = flight
    evaluating = true
    try {
      closeFlight(old)
      // Abort, iterator.return and owner cleanup can synchronously dispose
      // the replacement. Do not start work with an already aborted signal.
      if (!current(flight)) return state.snapshot
      const context: AsyncContext<T> = previous.hasValue
        ? { signal: flight.controller.signal, hasValue: true, previous: previous.value }
        : { signal: flight.controller.signal, hasValue: false, previous: undefined }
      const result = withRootContext(flight.root, producer!, context)
      const asynchronous =
        result !== null && (typeof result === 'object' || typeof result === 'function')
      const iteratorMethod = asynchronous
        ? (result as AsyncIterable<T>)[Symbol.asyncIterator]
        : undefined
      const then =
        asynchronous && typeof iteratorMethod !== 'function'
          ? (result as PromiseLike<T>).then
          : undefined
      if (typeof iteratorMethod === 'function') {
        flight.iterator = untrack(() => iteratorMethod.call(result))
        const next = flight.iterator.next
        if (typeof next !== 'function')
          throw new TypeError('[fict] Async iterator has no next method.')
        const advance = next.bind(flight.iterator)
        if (current(flight)) {
          stream(flight, advance)
        } else untrack(() => returnIterator(flight))
      } else if (typeof then === 'function') {
        // Always install both handlers, even if the producer disposed its owner.
        // Capture `then` once, with its receiver, and assimilate it in a job.
        const promise = Promise.resolve({
          then(resolve: (value: T) => void, reject: (error: unknown) => void) {
            Reflect.apply(then, result, [resolve, reject])
          },
        })
        observe(
          promise,
          subscribe<Reply<T>>(flight.generation, {
            resolve: value => settle(flight, () => state.publish(flight.generation, value)),
            reject: error => settle(flight, () => state.reject(flight.generation, error)),
          }),
        )
      } else {
        state.publish(flight.generation, result as T)
      }
    } catch (error) {
      if (!waitForInput(error, flight.generation, isAsyncRejection(error)))
        state.reject(flight.generation, error)
      untrack(() => returnIterator(flight))
    } finally {
      evaluating = false
    }
    return state.snapshot
  }

  const node = createAsyncGraphNode(
    evaluate,
    publish => {
      // Escaped readers keep latest(), but cannot start another generation.
      // Drop captures before abort or cleanup can throw or re-enter.
      producer = undefined
      owner = undefined
      disconnect()
      state.dispose()
      const flight = active
      active = undefined
      // Notify surviving observers before user teardown can throw. The graph
      // detaches its subscriptions in finally even on a cleanup failure.
      publish(state.snapshot)
      closeFlight(flight)
    },
    failInputs,
    options,
  )
  const readState = () => {
    if (evaluating)
      throw new Error('[fict] An async computation cannot read itself while producing.')
    const snapshot = state.snapshot.status === 'disposed' ? state.snapshot : node.read()
    state.trackTransitions()
    return snapshot
  }
  const accessor = (() => {
    const snapshot = readState()
    registerAsyncRead(accessor, snapshot)
    return readAsyncSnapshot(snapshot)
  }) as AsyncMemo<T>
  accessor.state = readState
  accessor.latest = () => {
    const snapshot = readState()
    if (snapshot.hasValue) return snapshot.value
    registerAsyncRead(accessor.latest, snapshot)
    return readAsyncSnapshot(snapshot)
  }
  accessor.refresh = () => {
    if (state.snapshot.status === 'disposed') throw new AsyncDisposedError()
    if (evaluating)
      throw new Error('[fict] An async computation cannot refresh itself while producing.')
    node.invalidate()
    untrack(node.read)
  }
  accessor.dispose = node.dispose
  Object.defineProperty(accessor, Symbol.for('fict:computed'), { value: true })
  return accessor
}
