import type { Cleanup } from './types'

// Root disposal pops from the end. For out-of-order stops, compact only
// after half the entries are empty, preserving order and amortized linear work.
// Only lists with holes and callbacks moved by compaction need bookkeeping.
const vacant = () => {}
const gaps = /* @__PURE__ */ Symbol('fict:cleanup-gaps')
type CleanupList = Cleanup[] & {
  [gaps]?: { count: number; moved?: WeakMap<Cleanup, number> }
}

export function unregisterCleanup(list: CleanupList, index: number, stop: Cleanup): void {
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
