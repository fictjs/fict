/** Causal readiness accounting, independent of reactive graph/cache policy. */
export type TransitionContext = ReadonlySet<TransitionScope> | undefined

let current: TransitionContext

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
