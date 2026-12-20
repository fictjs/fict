/**
 * Low-level DOM node helpers shared across runtime modules.
 * Keep template traversal separate to avoid a dependency on hydration state.
 */

import { isDocumentFragmentLike, isNodeLike } from './dom-guards'
import { moveChildBefore } from './dom-move'
import { tryRollback } from './rollback'
import { syncSelectValue } from './select-value'

const HYDRATED_FRAGMENT_NODES = /* @__PURE__ */ Symbol.for('fict:hydration-fragment-nodes')
const enum NodeType {
  Fragment = 11,
}

type HydratedFragment = DocumentFragment & { [HYDRATED_FRAGMENT_NODES]?: Node[] }

export function getHydratedFragmentNodes(node: Node): Node[] | undefined {
  return node.nodeType === NodeType.Fragment ? claimedNodes(node) : undefined
}

function claimedNodes(node: Node): Node[] | undefined {
  const nodes = (node as HydratedFragment)[HYDRATED_FRAGMENT_NODES]
  return Array.isArray(nodes) ? nodes : undefined
}

// Only call after identifying a fragment. A hydrated fragment can own
// live children even though its physical child list is empty.
export function getFragmentChildNodes(node: Node): Node[] {
  return claimedNodes(node) ?? Array.from(node.childNodes)
}

// A fragment empties on insertion. Keep its children as the identities used
// by all subsequent moves and removals, including claimed hydration nodes.
export function flattenFragments(nodes: Node[]): Node[] {
  return nodes.some(node => node?.nodeType === NodeType.Fragment)
    ? nodes.flatMap(node =>
        node?.nodeType === NodeType.Fragment ? getFragmentChildNodes(node) : node,
      )
    : nodes
}

/**
 * Convert a value to a flat array of DOM nodes.
 * Defensively handles proxies and non-DOM values.
 */
export function toNodeArray(
  node: Node | Node[] | unknown,
  ownerDocument: Document = document,
): Node[] {
  try {
    if (Array.isArray(node)) {
      // Preserve original array reference when it's already a flat Node array
      let allNodes = true
      for (const item of node) {
        if (!isNodeLike(item, ownerDocument)) {
          allNodes = false
          break
        }
      }
      if (allNodes) {
        return flattenFragments(node as Node[])
      }
      const result: Node[] = []
      for (const item of node) {
        result.push(...toNodeArray(item, ownerDocument))
      }
      return result
    }
    if (node === null || node === undefined || node === false) {
      return []
    }
  } catch {
    return []
  }

  if (isNodeLike(node, ownerDocument)) {
    try {
      if (isDocumentFragmentLike(node, ownerDocument)) {
        // A branded fragment can still have a shadowed nodeType getter.
        // Preserve the defensive checks on this arbitrary input path.
        return getHydratedFragmentNodes(node) ?? Array.from(node.childNodes)
      }
    } catch {
      // Ignore fragment check error
    }
    return [node as Node]
  }

  try {
    // Duck-type BindingHandle-like values
    if (typeof node === 'object' && node !== null && 'marker' in node) {
      return toNodeArray((node as { marker: unknown }).marker, ownerDocument)
    }
  } catch {
    // Ignore property check error
  }

  // Primitive fallback
  try {
    return [ownerDocument.createTextNode(String(node))]
  } catch {
    return [ownerDocument.createTextNode('')]
  }
}

/** Return the adopted or cloned node actually inserted. */
export function insertNodeBefore(parent: Node, nodeToInsert: Node, anchorNode: Node | null): Node {
  const doc = parent.ownerDocument
  if (nodeToInsert.ownerDocument !== doc && doc) {
    doc.adoptNode(nodeToInsert)
  }
  // A failed move must reach the caller's rollback. Cloning a retained
  // node would lose its bindings and can leave the original in the range.
  if (nodeToInsert.parentNode === parent) {
    moveChildBefore(parent, nodeToInsert, anchorNode)
    return nodeToInsert
  }
  try {
    parent.insertBefore(nodeToInsert, anchorNode)
    return nodeToInsert
  } catch (e: unknown) {
    return retryWithClone(parent, nodeToInsert, anchorNode, doc, e)
  }
}

// Only retry a failed insert that hasn't already attached the original node.
function retryWithClone(
  parent: Node,
  nodeToInsert: Node,
  anchorNode: Node | null,
  doc: Document | null,
  originalError: unknown,
): Node {
  if (!doc || nodeToInsert.parentNode === parent) throw originalError
  let clone: Node | undefined
  try {
    clone = doc.importNode(nodeToInsert, true)
    parent.insertBefore(clone, anchorNode)
    return clone
  } catch {
    // The caller still owns only the original node.
    if (clone) tryRollback(removeNodes, [clone])
  }
  throw originalError
}

/**
 * Insert nodes before an anchor node, preserving order.
 * Uses DocumentFragment for batch insertion when inserting multiple nodes.
 */
export function insertNodesBefore(
  parent: ParentNode & Node,
  nodes: Node[],
  anchor: Node | null,
): Node[] {
  if (nodes.length === 0) return []

  const doc = parent.ownerDocument
  // Only replacements are unknown to the caller until this function
  // returns. A later failure must not detach already-owned children.
  let clones: Node[] | undefined
  try {
    // Single node optimization - direct insertion
    if (nodes.length === 1) {
      const node = nodes[0]!
      if (node === undefined || node === null) return []
      if (node.nodeType === NodeType.Fragment) {
        return insertNodesBefore(parent, getFragmentChildNodes(node), anchor)
      }
      const inserted = insertNodeBefore(parent, node, anchor)
      const result = [inserted]
      if (inserted !== node) clones = result
      syncSelectValue(parent)
      return result
    }

    const children = flattenFragments(nodes)
    // Stage fresh nodes together. Retained children must move inside their
    // current parent so a focused subtree never passes through a fragment.
    const fragment =
      doc && !children.some(node => node?.parentNode === parent)
        ? doc.createDocumentFragment()
        : null
    const insertedNodes: Node[] = []
    for (const child of children) {
      if (!child) continue
      const inserted = insertNodeBefore(fragment ?? parent, child, fragment ? null : anchor)
      insertedNodes.push(inserted)
      if (inserted !== child) (clones ??= []).push(inserted)
    }
    if (fragment) parent.insertBefore(fragment, anchor)

    syncSelectValue(parent)
    return insertedNodes
  } catch (error) {
    if (clones) tryRollback(removeNodes, clones)
    throw error
  }
}

/**
 * Remove an array of nodes from the DOM.
 */
export function removeNodes(nodes: Node[]): void {
  // A block usually belongs to a single parent. Keep the insertion order
  // of select synchronization without allocating a Set for every row.
  let first: Node | undefined
  let others: Set<Node> | undefined
  for (const node of nodes) {
    const parent = node.parentNode
    if (parent) {
      parent.removeChild(node)
      if (!first) first = parent
      else if (parent !== first) (others ??= new Set()).add(parent)
    }
  }
  if (first) syncSelectValue(first)
  if (others) for (const parent of others) syncSelectValue(parent)
}
