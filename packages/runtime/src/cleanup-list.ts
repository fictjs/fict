import type { Cleanup } from './types'

// Internal registrations are shared by the graph and its cleanup list.
// Only a caller keeping a manual disposer retains the bound function.
export const disposeRegistration = /* @__PURE__ */ Symbol('fict:dispose-registration')
// Keep the position on internal registrations that already own an index.
// Inline DOM registrations can be frozen and use the weak fallback.
export const cleanupIndex = /* @__PURE__ */ Symbol('fict:cleanup-index')
interface CleanupRegistration {
  [disposeRegistration](): void
  [cleanupIndex]?: number
}
export type CleanupEntry = Cleanup | CleanupRegistration

export const EVENT_CLEANUPS = /* @__PURE__ */ Symbol('fict:event-cleanups')

// A list of adjacent listeners shares one root cleanup. A separator is
// needed only between live groups, not on every registration.
export interface EventSlot {
  prev: EventSlot | undefined
  /** null reserves a native listener until installation completes. */
  next: EventSlot | null | undefined
}

// Root disposal pops from the end. For out-of-order stops, compact only
// after enough cancellations, keeping the original order of live entries.
// Only lists with holes or relocated inline DOM nodes need bookkeeping.
const SMALL_CLEANUP_LIST = 16
const vacant = () => {}
export const cleanupGaps = /* @__PURE__ */ Symbol('fict:cleanup-gaps')
interface CleanupOwner {
  cleanups: CleanupEntry[] | undefined
  destroying?: boolean
  [EVENT_CLEANUPS]?: EventSlot | undefined
}

export type SweepGroups = (owner: CleanupOwner, list: CleanupEntry[], vacant: Cleanup) => void
interface CleanupGaps {
  // Includes potentially empty listener groups, which can be reused.
  count: number
  moved?: WeakMap<CleanupRegistration, number>
  rebuildAt?: number
  sweep?: SweepGroups | undefined
}
export type CleanupList = CleanupEntry[] & { [cleanupGaps]?: CleanupGaps | undefined }

export function cleanupPosition(
  list: CleanupList,
  index: number,
  stop: CleanupRegistration,
): number {
  if (list[index] === stop) return index
  const moved = list[cleanupGaps]?.moved?.get(stop)
  return moved !== undefined && list[moved] === stop ? moved : -1
}

// Repeated pop() calls can retain the peak backing array. Truncate at
// regular intervals so removing a suffix stays cheap and a surviving
// listener does not pin storage for thousands of cancelled siblings.
function dropTail(list: CleanupList): void {
  const end = list.length - 1
  if (end % 128 === 0) list.length = end
  else list.pop()
}

export function unregisterCleanup(
  owner: CleanupOwner | undefined,
  index: number,
  stop: CleanupRegistration,
): void {
  if (!owner?.cleanups || owner.destroying) return
  const list: CleanupList = owner.cleanups
  index = cleanupPosition(list, index, stop)
  if (index < 0) return
  if (!list[cleanupGaps] && index === list.length - 1) {
    dropTail(list)
    return
  }
  const slots = (list[cleanupGaps] ??= { count: 0 })
  list[index] = vacant
  slots.count++
  while (list[list.length - 1] === vacant) {
    dropTail(list)
    slots.count--
  }
  compact(owner, list, slots)
}

// Listener groups share a drain function, so an empty group cannot be
// located by callback identity. Count it with unrelated stops. Recheck
// the groups at compaction time because later listeners can reuse them.
export function retireCleanupGroup(owner: CleanupOwner, sweep: SweepGroups): void {
  const list: CleanupList | undefined = owner.cleanups
  if (!list || owner.destroying || list.length < SMALL_CLEANUP_LIST) return
  const slots = (list[cleanupGaps] ??= { count: 0 })
  slots.count++
  slots.sweep ??= sweep
  compact(owner, list, slots)
}

function compact(owner: CleanupOwner, list: CleanupList, slots: CleanupGaps): void {
  // Weak keys release nodes, but the index itself can stay as large
  // as the peak list. Rebuild after a halving even when tail stops have
  // left no holes. The successive rebuilds still take linear total work.
  if (!list.length) {
    list[cleanupGaps] = undefined
  } else if (slots.count * 2 >= list.length || list.length <= (slots.rebuildAt ?? 0)) {
    if (slots.sweep) {
      slots.sweep(owner, list, vacant)
      slots.sweep = undefined
    }
    let moved: WeakMap<CleanupRegistration, number> | undefined
    let next = 0
    for (const entry of list) {
      if (entry === vacant) continue
      // Plain callbacks can never be cancelled by position. Do not inspect
      // their properties or retain a relocation index for them.
      if (typeof entry !== 'function') {
        if (entry[cleanupIndex] === undefined) {
          // An inline row node may already be frozen.
          moved ??= new WeakMap()
          moved.set(entry, next)
        } else if (entry[cleanupIndex] >= 0) {
          // Do not revive a registration revoked by a reentrant stop.
          entry[cleanupIndex] = next
        }
      }
      list[next++] = entry
    }
    list.length = next
    if (moved) {
      slots.moved = moved
      slots.rebuildAt = next >>> 1
      slots.count = 0
    } else {
      list[cleanupGaps] = undefined
    }
  }
}

// Small lists are common on repeated row mounts. Copy only dense lists,
// leaving the indices and relocation metadata of sparse lists untouched.
export function trimCleanups(owner: { cleanups: CleanupList }): void {
  const list = owner.cleanups
  if (list.length > 0 && list.length < SMALL_CLEANUP_LIST && !list[cleanupGaps])
    owner.cleanups = list.slice()
}
