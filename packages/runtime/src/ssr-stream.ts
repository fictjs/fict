import { __fictGetCurrentSSRSession, type SSRTaskRunner } from './ssr-current'

export interface SSRStreamHooks {
  registerBoundary?: (start: Comment, end: Comment) => string | null
  registerErrorBoundary?: (start: Comment, end: Comment) => string | null
  boundaryPending?: (id: string) => void
  boundaryResolved?: (id: string) => void
  boundaryAbandoned?: (id: string) => void
  onError?: (error: unknown, boundaryId?: string) => void
}

let ssrStreamHooks: SSRStreamHooks | null = null
const boundaryStack: string[] = []

export function __fictGetSSRStreamHooks(): SSRStreamHooks | null {
  const session = __fictGetCurrentSSRSession()
  return session ? (session.streamHooks as SSRStreamHooks | null) : ssrStreamHooks
}

function getBoundaryStack(): string[] {
  return __fictGetCurrentSSRSession()?.boundaryStack ?? boundaryStack
}

export function __fictSetSSRStreamHooks(hooks: SSRStreamHooks | null): void {
  if (hooks) enableBoundaryStreams()
  const session = __fictGetCurrentSSRSession()
  if (session) session.streamHooks = hooks
  else ssrStreamHooks = hooks
  if (!hooks) getBoundaryStack().length = 0
}

export function __fictGetCurrentSSRBoundary(): string | null {
  const stack = getBoundaryStack()
  return stack.length > 0 ? stack[stack.length - 1]! : null
}

// Enable the reader for global hooks and for sessions (including carriers
// which already have a store). Never cache request data in the reader.
export let captureBoundaryStream: (() => BoundaryStream | undefined) | undefined

export function enableBoundaryStreams(): void {
  captureBoundaryStream ??= capture
}

function capture(): BoundaryStream | undefined {
  const hooks = __fictGetSSRStreamHooks()
  return hooks ? new BoundaryStream(hooks) : undefined
}

// Suspense and ErrorBoundary share the stream protocol. Only streamed
// boundaries need an id, pending state and deferred resolution bookkeeping.
class BoundaryStream {
  private id: string | null = null
  private pending = false
  private scheduled = false

  constructor(private readonly hooks: SSRStreamHooks) {}

  register(
    start: Comment,
    end: Comment,
    method: 'registerBoundary' | 'registerErrorBoundary',
  ): void {
    const { hooks } = this
    if (!hooks[method]) return
    const id = (this.id = hooks[method](start, end) ?? null)
    if (id) {
      start.data = `fict:suspense-start:${id}`
      end.data = `fict:suspense-end:${id}`
    }
  }

  push(): boolean {
    if (!this.id) return false
    getBoundaryStack().push(this.id)
    return true
  }

  pop(): void {
    const stack = getBoundaryStack()
    if (stack.length) stack.pop()
  }

  suspend(): void {
    if (!this.pending && this.id && this.hooks.boundaryPending) {
      this.pending = true
      this.hooks.boundaryPending(this.id)
    }
  }

  resolve(): void {
    if (this.pending && this.id && this.hooks.boundaryResolved) {
      this.pending = false
      this.hooks.boundaryResolved(this.id)
    }
  }

  scheduleResolution(run: SSRTaskRunner, settled: () => boolean): void {
    const { id } = this
    const resolve = this.hooks.boundaryResolved
    if (this.scheduled || !this.pending || !id || !resolve) return
    this.scheduled = true
    // Signal writes from onResolve flush in a microtask. Let that work
    // reveal another suspension before the stream can finalize.
    void Promise.resolve().then(() => {
      run(() => {
        this.scheduled = false
        if (!settled() || !this.pending) return
        this.pending = false
        resolve(id)
      })
    })
  }

  report(error: unknown): boolean {
    if (!this.hooks.onError) return false
    this.hooks.onError(error, this.id ?? undefined)
    return true
  }

  abandon(): void {
    if (this.id && this.hooks.boundaryAbandoned) {
      this.pending = false
      this.hooks.boundaryAbandoned(this.id)
    }
  }
}
