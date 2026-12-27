/** Causal readiness accounting, independent of reactive graph/cache policy. */
export type TransitionContext = ReadonlySet<TransitionScope> | undefined

export interface TransitionLease {
  readers: number
  generation: boolean
  close: (() => void) | undefined
}

export interface AsyncTransitionTarget {
  pending: PromiseLike<void> | undefined
  transitions: Map<TransitionScope, TransitionLease> | undefined
  getLeases(): Set<TransitionLease> | undefined
  setLeases(leases: Set<TransitionLease>): void
}

export type AsyncTransitionTracker = (
  target: AsyncTransitionTarget,
  consumer: boolean,
) => (() => void) | undefined

let current: TransitionContext
export let asyncTransitionTracker: AsyncTransitionTracker | undefined

// Published contexts never change membership. A nested transition copies
// before adding its scope. Cancellation inside a callback requires filtering.
export function captureTransitionContext(): TransitionContext {
  if (!current?.size) return undefined
  for (const scope of current) {
    if (!scope.active) {
      let active: Set<TransitionScope> | undefined
      for (const other of current) if (other.active) (active ??= new Set()).add(other)
      return active
    }
  }
  return current
}

export function withTransitionContext<T>(context: TransitionContext, fn: () => T): T {
  const previous = current
  current = context
  try {
    return fn()
  } finally {
    current = previous
  }
}

// Repeated visits to an unresolved cache entry must not leave one Promise
// reaction per departed reader. Share a reaction until the next token waiter.
function watchTransitions(pending: PromiseLike<void>): Set<TransitionLease> {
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

function trackAsyncTransitions(
  target: AsyncTransitionTarget,
  consumer: boolean,
): (() => void) | undefined {
  const pending = target.pending
  const context = captureTransitionContext()
  if (!pending || !context) return
  const transitions = (target.transitions ??= new Map())
  let subscriptions: TransitionLease[] | undefined
  for (const scope of context) {
    let lease = transitions.get(scope)
    if (!lease) {
      let leases = target.getLeases()
      if (!leases) target.setLeases((leases = watchTransitions(pending)))
      lease = retainTransition(scope, transitions, leases)
    }
    if (consumer) {
      lease.readers++
      if (context.size === 1) return releaseReaders(lease)
      ;(subscriptions ??= []).push(lease)
    } else lease.generation = true
  }
  return subscriptions ? releaseReaders(subscriptions) : undefined
}

export class TransitionScope {
  active = true
  private count = 1
  private closed = false
  private finishQueued = false
  private finished: (() => void) | undefined
  // The common case waits for one request. Allocate an index only when
  // requests overlap, so arbitrary early releases remain constant-time.
  private cancellations: (() => void) | Set<() => void> | undefined

  constructor(finished: () => void) {
    asyncTransitionTracker ??= trackAsyncTransitions
    this.finished = finished
  }

  retain(onCancel?: () => void): () => void {
    if (!this.active) return () => {}
    this.count++
    if (onCancel) {
      const current = this.cancellations
      if (!current) this.cancellations = onCancel
      else if (typeof current === 'function') this.cancellations = new Set([current, onCancel])
      else current.add(onCancel)
    }
    let released = false
    return () => {
      if (released) return
      released = true
      if (onCancel) {
        const current = this.cancellations
        if (current === onCancel) this.cancellations = undefined
        else if (typeof current !== 'function') current?.delete(onCancel)
      }
      this.release()
    }
  }

  close(): void {
    if (this.closed) return
    this.closed = true
    this.release()
  }

  cancel(): void {
    if (!this.active) return
    this.active = false
    const finished = this.finished
    this.finished = undefined
    // A cache or memo outside this owner may never settle. Unlink the
    // readiness leases before publishing completion to surviving owners.
    const cancellations = this.cancellations
    this.cancellations = undefined
    if (typeof cancellations === 'function') cancellations()
    else if (cancellations) for (const cancel of cancellations) cancel()
    if (finished) withTransitionContext(undefined, finished)
  }

  private release(): void {
    if (!this.active || --this.count !== 0 || this.finishQueued) return
    this.finishQueued = true
    // Publication may schedule another computation before this turn completes.
    // Recheck after its synchronous registration instead of reporting a gap.
    void Promise.resolve().then(() => {
      this.finishQueued = false
      if (this.count === 0) this.cancel()
    })
  }
}
