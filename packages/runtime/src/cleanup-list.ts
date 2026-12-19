import type { Cleanup } from './types'

// Internal registrations are shared by the graph and its cleanup list.
// Only a caller keeping a manual disposer retains the bound function.
export const disposeRegistration = /* @__PURE__ */ Symbol('fict:dispose-registration')
export type CleanupEntry = Cleanup | { [disposeRegistration](): void }

export const EVENT_CLEANUPS = /* @__PURE__ */ Symbol('fict:event-cleanups')

// The first entry marks a new cleanup group. Only cancellation of the
// final entry of a still-registered group needs a separate placeholder.
export interface EventSlot {
  prev: EventSlot | undefined
  next: EventSlot | undefined
  /** null during native installation, undefined if unowned or detached. */
  first: boolean | 'empty' | null | undefined
}

// Root disposal pops from the end. For out-of-order stops, compact only
// after half the entries are empty, preserving order and amortized linear work.
// Only lists with holes and callbacks moved by compaction need bookkeeping.
const vacant = () => {}
const gaps = /* @__PURE__ */ Symbol('fict:cleanup-gaps')
type CleanupList = CleanupEntry[] & {
  [gaps]?: { count: number; moved?: WeakMap<CleanupEntry, number> }
}

export function unregisterCleanup(list: CleanupList, index: number, stop: CleanupEntry): void {
  const state = list[gaps]
  if (list[index] !== stop) {
    const position = state?.moved?.get(stop)
    if (position === undefined || list[position] !== stop) return
    index = position
  }
  if (!state && index === list.length - 1) {
    list.pop()
    return
  }
  const slots = (list[gaps] ??= { count: 0 })
  list[index] = vacant
  slots.count++
  while (list[list.length - 1] === vacant) {
    list.pop()
    slots.count--
  }
  if (slots.count > 0 && slots.count * 2 >= list.length) {
    const moved = (slots.moved ??= new WeakMap())
    let next = 0
    for (const entry of list) {
      if (entry === vacant) continue
      moved.set(entry, next)
      list[next++] = entry
    }
    list.length = next
    slots.count = 0
  }
}

// Small lists are common on repeated row mounts. Copy only dense lists,
// leaving the indices and relocation metadata of sparse lists untouched.
export function trimCleanups(owner: { cleanups: CleanupList }): void {
  const list = owner.cleanups
  if (list.length > 0 && list.length < 16 && !list[gaps]) owner.cleanups = list.slice()
}
