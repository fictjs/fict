import {
  createAsyncMemo,
  type AsyncContext,
  type AsyncMemo,
  type AsyncMemoOptions,
} from './async-memo'
import { createEffect, createPostEffect } from './effect'
import { isDev } from './environment'
import type { HookContext } from './hooks'
import { claims } from './hydration-claims'
import { createMemo } from './memo'
import { prepareChild } from './prepare-child'
import { scopeHost } from './resume-context'
import {
  createSignal,
  type SignalAccessor,
  type ComputedAccessor,
  type EffectOptions,
  type MemoOptions,
  type SignalOptions,
} from './signal'

function assertRenderContext(ctx: HookContext, hookName: string): void {
  if (!ctx.rendering) {
    const message = isDev
      ? `${hookName} can only be used during render execution`
      : 'FICT:E_HOOK_RENDER'
    throw new Error(message)
  }
}

export function __fictUseSignal<T>(
  ctx: HookContext,
  initial: T,
  optionsOrSlot?: number | SignalOptions<T>,
  slot?: number,
): SignalAccessor<T> {
  assertRenderContext(ctx, '__fictUseSignal')
  const options = typeof optionsOrSlot === 'number' ? undefined : optionsOrSlot
  const resolvedSlot = typeof optionsOrSlot === 'number' ? optionsOrSlot : slot
  const index = resolvedSlot ?? ctx.cursor++
  if (!ctx.slots[index]) {
    ctx.slots[index] = createSignal(initial, options)
  }
  if (options?.name) {
    if (!ctx.slotMap) ctx.slotMap = Object.create(null) as Record<string, number>
    Object.defineProperty(ctx.slotMap, options.name, {
      value: index,
      writable: true,
      enumerable: true,
      configurable: true,
    })
  }
  return ctx.slots[index] as SignalAccessor<T>
}

export function __fictUseMemo<T>(
  ctx: HookContext,
  fn: () => T,
  optionsOrSlot?: number | MemoOptions<T>,
  slot?: number,
): ComputedAccessor<T> {
  assertRenderContext(ctx, '__fictUseMemo')
  const options = typeof optionsOrSlot === 'number' ? undefined : optionsOrSlot
  const resolvedSlot = typeof optionsOrSlot === 'number' ? optionsOrSlot : slot
  const index = resolvedSlot ?? ctx.cursor++
  if (!ctx.slots[index]) {
    // Whoever reads the value inserts its JSX, not the first reader.
    ctx.slots[index] = createMemo(claims || scopeHost ? () => prepareChild(fn) : fn, options)
  }
  return ctx.slots[index] as ComputedAccessor<T>
}

export function __fictUseAsyncMemo<T>(
  ctx: HookContext,
  produce: (context: AsyncContext<T>) => T | PromiseLike<T> | AsyncIterable<T>,
  optionsOrSlot?: number | AsyncMemoOptions,
  slot?: number,
): AsyncMemo<T> {
  assertRenderContext(ctx, '__fictUseAsyncMemo')
  const options = typeof optionsOrSlot === 'number' ? undefined : optionsOrSlot
  const resolvedSlot = typeof optionsOrSlot === 'number' ? optionsOrSlot : slot
  const index = resolvedSlot ?? ctx.cursor++
  if (!ctx.slots[index]) {
    ctx.asyncSlots = true
    ctx.slots[index] = createAsyncMemo(produce, options)
  }
  return ctx.slots[index] as AsyncMemo<T>
}

/** A setup statement that reads reactive state. It runs in its place and after every change. */
export function __fictUseEffect(
  ctx: HookContext,
  fn: () => void,
  optionsOrSlot?: number | EffectOptions,
  slot?: number,
): void {
  useEffectSlot(createEffect, '__fictUseEffect', ctx, fn, optionsOrSlot, slot)
}

/** An effect that starts after the mount and runs again after the DOM bindings of a change. */
export function __fictUsePostEffect(
  ctx: HookContext,
  fn: () => void,
  optionsOrSlot?: number | EffectOptions,
  slot?: number,
): void {
  useEffectSlot(createPostEffect, '__fictUsePostEffect', ctx, fn, optionsOrSlot, slot)
}

function useEffectSlot(
  create: typeof createEffect,
  hookName: string,
  ctx: HookContext,
  fn: () => void,
  optionsOrSlot: number | EffectOptions | undefined,
  slot: number | undefined,
): void {
  const options = typeof optionsOrSlot === 'number' ? undefined : optionsOrSlot
  const resolvedSlot = typeof optionsOrSlot === 'number' ? optionsOrSlot : slot
  // fix: When a slot number is provided, we trust the compiler has allocated this slot.
  // This allows effects inside conditional callbacks to work even outside render context.
  // The slot number proves this is a known, statically-allocated effect location.
  if (resolvedSlot !== undefined) {
    if (ctx.slots[resolvedSlot]) {
      // Effect already exists, nothing to do
      return
    }
    // Create the effect even outside render context - the slot number proves validity
    ctx.slots[resolvedSlot] = create(fn, options)
    return
  }

  // For cursor-based allocation (no slot number), we need render context
  assertRenderContext(ctx, hookName)
  const index = ctx.cursor++
  if (!ctx.slots[index]) {
    ctx.slots[index] = create(fn, options)
  }
}
