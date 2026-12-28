import { moveChildBefore } from './dom-move'
import { syncSelectValue } from './select-value'

/**
 * Keep the longest already ordered sequence attached when reordering a DOM range.
 */
export default function reconcileArrays(parent: ParentNode, previous: Node[], next: Node[]): void {
  reconcileRange(parent, previous, next, neverDisposed)
}

const neverDisposed = () => false

// A host callback may synchronously destroy an owned range. Its local node
// buffers remain valid for rollback, but are no longer insertion targets.
export function reconcileRange(
  parent: ParentNode,
  previous: Node[],
  next: Node[],
  disposed: () => boolean,
): void {
  let start = 0
  let oldEnd = previous.length
  let end = next.length
  let anchor: Node | null = previous[oldEnd - 1]?.nextSibling ?? null
  while (start < oldEnd && start < end && previous[start] === next[start]) start++
  while (start < oldEnd && start < end && previous[oldEnd - 1] === next[end - 1]) {
    oldEnd--
    anchor = next[--end]!
  }

  // After trimming, a lone replacement cannot be the removed node.
  // Pure removals and single inserts also have no ordering to compute.
  // Disposal releases the new order. Finish removing the obsolete nodes
  // from this parent, even when a disconnect callback disposed the owner.
  if (start === end || (end === start + 1 && oldEnd <= end)) {
    for (let i = start; i < oldEnd; i++) {
      const child = previous[i]!
      if (child.parentNode === parent) parent.removeChild(child)
    }
    if (start < end && !disposed()) moveChildBefore(parent, next[start]!, anchor, disposed)
  } else if (start === oldEnd) {
    // Keep the insertion range stable even if a DOM callback mutates next.
    const added = next.slice(start, end)
    const fragment = !added.some(node => node.parentNode === parent)
      ? parent.ownerDocument?.createDocumentFragment()
      : null
    const host = fragment ?? parent
    const before = fragment ? null : anchor
    for (let i = 0; i < added.length; i++) {
      moveChildBefore(host, added[i]!, before, disposed)
      if (disposed()) return
    }
    if (fragment) parent.insertBefore(fragment, anchor)
  } else {
    reorderRange(parent, previous, next, start, oldEnd, end, anchor, disposed)
  }
  if (!disposed()) syncSelectValue(parent)
}

// Appending and clearing never need an index or a longest increasing
// subsequence. Keep that work local to genuinely overlapping ranges.
function reorderRange(
  parent: ParentNode,
  previous: Node[],
  next: Node[],
  start: number,
  oldEnd: number,
  end: number,
  anchor: Node | null,
  disposed: () => boolean,
): void {
  const positions = new Map<Node, number>()
  for (let i = start; i < end; i++) positions.set(next[i]!, i)
  const tails: number[] = []
  const predecessors: (number | undefined)[] = []
  for (let i = start; i < oldEnd; i++) {
    const node = previous[i]!
    const position = positions.get(node)
    if (position === undefined) {
      if (node.parentNode === parent) parent.removeChild(node)
      continue
    }
    // Keep the smallest destination index at each subsequence length.
    let low = 0
    let high = tails.length
    // Almost-sorted lists usually extend the last subsequence directly.
    if (high > 0 && tails[high - 1]! < position) low = high
    while (low < high) {
      const middle = (low + high) >>> 1
      if (tails[middle]! < position) low = middle + 1
      else high = middle
    }
    // Keep absolute DOM positions, but store links only for the changed window.
    predecessors[position - start] = tails[low - 1]
    tails[low] = position
  }
  let retained: number | undefined = tails[tails.length - 1]
  for (let i = end - 1; i >= start; i--) {
    const child = next[i]!
    if (i === retained) retained = predecessors[i - start]
    else if (disposed()) return
    else moveChildBefore(parent, child, anchor, disposed)
    anchor = child
  }
}

export { reconcileArrays as reconcileNodes }
