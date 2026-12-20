import {
  captureTransitionContext,
  type TransitionContext,
  type TransitionScope,
} from './transition-scope'

/** Shared readiness protocol for graph computations and data-policy adapters. */
const ASYNC_PENDING = /* @__PURE__ */ Symbol.for('fict:async-pending')

export interface AsyncPending extends PromiseLike<void> {
  readonly [ASYNC_PENDING]: true
  readonly generation: number
}

type AsyncValue<T> =
  | { readonly hasValue: false; readonly value: undefined }
  | { readonly hasValue: true; readonly value: T }

/** A value of `undefined` and a rejection of `undefined` are both representable. */
export type AsyncSnapshot<T> = { readonly generation: number } & (
  | {
      readonly status: 'uninitialized'
      readonly hasValue: false
      readonly value: undefined
      readonly error: undefined
      readonly pending: undefined
    }
  | {
      readonly status: 'pending'
      readonly hasValue: false
      readonly value: undefined
      readonly error: undefined
      readonly pending: AsyncPending
    }
  | {
      readonly status: 'ready'
      readonly hasValue: true
      readonly value: T
      readonly error: undefined
      readonly pending: undefined
    }
  | {
      readonly status: 'refreshing'
      readonly hasValue: true
      readonly value: T
      readonly error: undefined
      readonly pending: AsyncPending
    }
  | ({
      readonly status: 'errored'
      readonly error: unknown
      readonly pending: undefined
    } & AsyncValue<T>)
  | ({
      readonly status: 'disposed'
      readonly error: undefined
      readonly pending: undefined
    } & AsyncValue<T>)
)

export class AsyncDisposedError extends Error {
  constructor() {
    super('[fict] Cannot read or restart a disposed async computation.')
    this.name = 'AsyncDisposedError'
  }
}

export class AsyncEmptyError extends Error {
  constructor() {
    super('[fict] An async iterable completed without yielding a value.')
    this.name = 'AsyncEmptyError'
  }
}

export function isAsyncPending(value: unknown): value is AsyncPending {
  if ((typeof value !== 'object' && typeof value !== 'function') || value === null) return false
  try {
    return (value as Partial<AsyncPending>)[ASYNC_PENDING] === true
  } catch {
    // An arbitrary thrown value can be a revoked Proxy or have a throwing
    // property getter. Classifying it must not replace the original failure.
    return false
  }
}

interface Flight {
  generation: number
  // No waiter yet, an active resolver, or a completed generation (null).
  wake: (() => void) | undefined | null
  yielded: boolean
  leases?: Set<TransitionLease> | undefined
}

function wake(flight: Flight | undefined): void {
  if (!flight) return
  flight.wake?.()
  flight.wake = null
  if (flight.leases) flight.leases = undefined
}

// A synchronous producer or an imperative state() read may never suspend.
// All early and late waiters on a token share the same asynchronous wakeup.
function createPending(flight: Flight): AsyncPending {
  let ready: Promise<void> | undefined
  const then: AsyncPending['then'] = (resolve, reject) => {
    // A waiter must run between transition releases registered before
    // and after it, even when they share the same pending token.
    if (flight.leases) flight.leases = undefined
    ready ??=
      flight.wake === null
        ? Promise.resolve()
        : new Promise<void>(wake => {
            flight.wake = wake
          })
    return ready.then(resolve, reject)
  }
  return Object.freeze({ [ASYNC_PENDING]: true as const, generation: flight.generation, then })
}

interface TransitionLease {
  readers: number
  generation: boolean
  close: (() => void) | undefined
}

// Repeated visits to an unresolved cache entry must not leave one Promise
// reaction per departed reader. Share a reaction until the next token waiter.
function watchTransitions(pending: AsyncPending): Set<TransitionLease> {
  const leases = new Set<TransitionLease>()
  const settle = () => {
    for (const lease of leases) lease.close?.()
  }
  void pending.then(settle, settle)
  return leases
}

function retainTransition(
  scope: TransitionScope,
  transitions: Map<TransitionScope, TransitionLease>,
  leases: Set<TransitionLease>,
): TransitionLease {
  const lease: TransitionLease = {
    readers: 0,
    generation: false,
    close() {
      lease.close = undefined
      transitions.delete(scope)
      leases.delete(lease)
      release()
    },
  }
  const release = scope.retain(lease.close)
  transitions.set(scope, lease)
  leases.add(lease)
  return lease
}

function dropReader(lease: TransitionLease): void {
  if (lease.close && --lease.readers === 0 && !lease.generation) lease.close()
}

// Hold a single lease directly. Only nested transitions need an array.
// The owner can keep its cleanup after settlement, so capture neither
// the original context nor the generation map.
function releaseReaders(
  subscriptions: TransitionLease | TransitionLease[] | undefined,
): () => void {
  return () => {
    const current = subscriptions
    subscriptions = undefined
    if (Array.isArray(current)) {
      for (const lease of current) dropReader(lease)
    } else if (current) dropReader(current)
  }
}

export function readAsyncSnapshot<T>(snapshot: AsyncSnapshot<T>): T {
  switch (snapshot.status) {
    case 'ready':
      return snapshot.value
    case 'pending':
    case 'refreshing':
      throw snapshot.pending
    case 'errored':
      throw snapshot.error
    case 'disposed':
      throw new AsyncDisposedError()
    default:
      throw new Error('[fict] Async computation has not started.')
  }
}

/**
 * Contains no signals, effects, transport, or cache policy. A graph node owns
 * this state and publishes changed snapshots through its existing subscriptions.
 * Transport cancellation is separate: even a transport ignoring abort cannot
 * commit a superseded generation through this protocol.
 */
export class AsyncState<T> {
  private current: AsyncSnapshot<T> = Object.freeze({
    generation: 0,
    status: 'uninitialized',
    hasValue: false,
    value: undefined,
    error: undefined,
    pending: undefined,
  })
  private flight: Flight | undefined
  private transitions: Map<TransitionScope, TransitionLease> | undefined

  constructor(private readonly trackGeneration = true) {}

  get snapshot(): AsyncSnapshot<T> {
    return this.current
  }

  get transitionContext(): TransitionContext {
    return this.transitions?.size ? new Set(this.transitions.keys()) : undefined
  }

  /** Cache readers may release readiness separately from shared transport. */
  trackTransitions(consumer = false): (() => void) | undefined {
    const pending = this.current.pending
    const context = captureTransitionContext()
    if (!pending || !context) return
    const transitions = (this.transitions ??= new Map())
    let subscriptions: TransitionLease[] | undefined
    for (const scope of context) {
      const lease =
        transitions.get(scope) ??
        retainTransition(scope, transitions, (this.flight!.leases ??= watchTransitions(pending)))
      if (consumer) {
        lease.readers++
        if (context.size === 1) return releaseReaders(lease)
        ;(subscriptions ??= []).push(lease)
      } else lease.generation = true
    }
    return subscriptions ? releaseReaders(subscriptions) : undefined
  }

  begin(retainValue = true): AsyncPending {
    if (this.current.status === 'disposed') throw new AsyncDisposedError()
    wake(this.flight)
    const generation = this.current.generation + 1
    this.flight = { generation, wake: undefined, yielded: false }
    const token = createPending(this.flight)
    this.transitions = undefined
    this.current = Object.freeze(
      retainValue && this.current.hasValue
        ? {
            generation,
            status: 'refreshing',
            hasValue: true,
            value: this.current.value,
            error: undefined,
            pending: token,
          }
        : {
            generation,
            status: 'pending',
            hasValue: false,
            value: undefined,
            error: undefined,
            pending: token,
          },
    )
    if (this.trackGeneration) this.trackTransitions()
    return token
  }

  /** `final: false` publishes an iterator yield while retaining that generation. */
  publish(generation: number, value: T, final = true): boolean {
    const flight = this.flight
    if (!flight || flight.generation !== generation) return false
    this.current = Object.freeze({
      generation,
      status: 'ready',
      hasValue: true,
      value,
      error: undefined,
      pending: undefined,
    })
    flight.yielded = true
    wake(flight)
    if (final) this.flight = undefined
    return true
  }

  reject(generation: number, error: unknown): boolean {
    const flight = this.flight
    if (!flight || flight.generation !== generation) return false
    this.current = Object.freeze({ ...this.current, status: 'errored', error, pending: undefined })
    this.flight = undefined
    wake(flight)
    return true
  }

  /** An iterator's return value is not a yield, including during refresh. */
  complete(generation: number): boolean {
    const flight = this.flight
    if (!flight || flight.generation !== generation) return false
    if (!flight.yielded) return this.reject(generation, new AsyncEmptyError())
    this.flight = undefined
    wake(flight)
    return true
  }

  dispose(): boolean {
    if (this.current.status === 'disposed') return false
    const flight = this.flight
    this.flight = undefined
    this.transitions = undefined
    this.current = Object.freeze({
      ...this.current,
      status: 'disposed',
      error: undefined,
      pending: undefined,
    })
    wake(flight)
    return true
  }

  read(): T {
    return readAsyncSnapshot(this.current)
  }

  /** Explicit stale reads never turn an absent value into an invented value. */
  latest(): T {
    return this.current.hasValue ? this.current.value : this.read()
  }
}
