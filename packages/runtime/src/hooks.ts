import { isDev } from './environment'
import { resetComponentRenderPhase, runComponentRender } from './render-phase'

// The renderer and devtools share the component stack independently of slot allocation.
export interface HookContext {
  slots: unknown[]
  cursor: number
  rendering?: boolean
  componentId?: number
  parentId?: number
  scopeId?: string
  scopeType?: string
  slotMap?: Record<string, number>
  /** Async graph slots have no Preview snapshot/resume ABI. */
  asyncSlots?: true
}

const ctxStack: HookContext[] = []
let preparedContext: HookContext | null = null

export function __fictUseContext(): HookContext {
  if (ctxStack.length === 0) {
    // fix: Don't silently create context when called outside render.
    // This would cause a memory leak and undefined behavior.
    const message = isDev
      ? 'Invalid hook call: hooks can only be used while rendering a component. ' +
        'Make sure you are not calling hooks in event handlers or outside of components.'
      : 'FICT:E_HOOK_OUTSIDE_RENDER'
    throw new Error(message)
  }
  const ctx = ctxStack[ctxStack.length - 1]!
  // fix: Only reset cursor when starting a new render, not during an existing render.
  // This allows custom hooks to share the same hook slot sequence as the calling component,
  // similar to React's "rules of hooks" where hooks are called in consistent order.
  if (!ctx.rendering) {
    ctx.cursor = 0
    ctx.rendering = true
  }
  return ctx
}

export function __fictPushContext(): HookContext {
  const ctx: HookContext = preparedContext ?? { slots: [], cursor: 0 }
  preparedContext = null
  ctxStack.push(ctx)
  return ctx
}

export function __fictPrepareContext(ctx: HookContext): void {
  preparedContext = ctx
}

export function __fictGetCurrentComponentId(): number | undefined {
  return ctxStack[ctxStack.length - 1]?.componentId
}

export function __fictPopContext(): void {
  // fix: Reset rendering flag when popping to avoid state leakage
  const ctx = ctxStack.pop()
  if (ctx) ctx.rendering = false
}

export function __fictResetContext(): void {
  ctxStack.length = 0
  resetComponentRenderPhase()
}

export function __fictRender<T>(ctx: HookContext, fn: () => T): T {
  ctxStack.push(ctx)
  ctx.cursor = 0
  ctx.rendering = true
  try {
    return runComponentRender(fn)
  } finally {
    ctx.rendering = false
    ctxStack.pop()
  }
}
