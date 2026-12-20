function containsFocus(node: Node): boolean {
  return (
    node.nodeType === 1 &&
    node.contains((node.getRootNode() as Document | ShadowRoot).activeElement ?? null)
  )
}

// New children only need a native insert, including during fragment assembly.
export function moveChildBefore(parent: Node, node: Node, before: Node | null): void {
  if (node.parentNode === parent) {
    moveRetained(parent, node, before)
  } else {
    parent.insertBefore(node, before)
  }
}

/** Reorder a retained child without detaching the focused subtree. */
function moveRetained(parent: Node, node: Node, before: Node | null): void {
  if (node === before || node.nextSibling === before) return
  const target = parent as ParentNode & { moveBefore?: (node: Node, before: Node | null) => void }
  const move = target.moveBefore ?? parent.insertBefore
  if (containsFocus(node)) {
    // Even native moveBefore can reset text selection in an active editor.
    // Leave its subtree in place and move the intervening siblings across it.
    const earlier = before && node.compareDocumentPosition(before) & 2
    const end = earlier ? node : before
    const anchor = earlier ? node.nextSibling : node
    let sibling = earlier ? before : node.nextSibling
    while (sibling && sibling !== end) {
      const next = sibling.nextSibling
      move.call(parent, sibling, anchor)
      sibling = next
    }
    return
  }
  move.call(parent, node, before)
}
