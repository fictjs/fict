/**
 * Low-level DOM node helpers shared across runtime modules.
 * Keep this file dependency-free to avoid module cycles.
 */

import { isDocumentFragmentLike, isNodeLike } from './dom-guards'
import { moveChildBefore } from './dom-move'
import { claims, HYDRATED_TEMPLATE_NODE } from './hydration'
import { tryRollback } from './rollback'
import { syncSelectValue } from './select-value'

const HYDRATED_FRAGMENT_NODES = Symbol.for('fict:hydration-fragment-nodes')
const HYDRATED_INSERT_START = Symbol('fict:hydration-insert-start')
const enum NodeType {
  Fragment = 11,
}

type HydratedFragment = DocumentFragment & { [HYDRATED_FRAGMENT_NODES]?: Node[] }
type HydratedTemplateNode = Node & { [HYDRATED_TEMPLATE_NODE]?: Node }
type HydratedInsertMarker = Node & { [HYDRATED_INSERT_START]?: Node }

// A physical template path never writes the private marker. Install its
// consumer only when resolving a logical path, keeping it available even
// if insertion happens after the hydration frame has returned.
export let takeHydratedInsertStart: typeof takeStart | undefined

function takeStart(marker: Node): Node | undefined {
  const target = marker as HydratedInsertMarker
  const start = target[HYDRATED_INSERT_START]
  delete target[HYDRATED_INSERT_START]
  return start
}

function getHydratedFragmentNodes(node: Node): Node[] | undefined {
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
    // A host may throw after forwarding the insertion to the DOM.
    if (doc && nodeToInsert.parentNode !== parent) {
      let clone: Node | undefined
      try {
        clone = doc.importNode(nodeToInsert, true)
        parent.insertBefore(clone, anchorNode)
        return clone
      } catch {
        // The caller still owns only the original node.
        if (clone) tryRollback(removeNodes, [clone])
      }
    }
    throw e
  }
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

const SLOT_START = 'fict:slot:start'
const SLOT_END = 'fict:slot:end'

function isSlotStart(node: Node | null): node is Comment {
  return !!(node && node.nodeType === 8 && (node as Comment).data === SLOT_START)
}

function isSlotEnd(node: Node | null): node is Comment {
  return !!(node && node.nodeType === 8 && (node as Comment).data === SLOT_END)
}

export function getSlotEnd(start: Comment): Comment {
  let depth = 1
  let cursor: Node | null = start.nextSibling
  while (cursor) {
    if (isSlotStart(cursor)) {
      depth++
    } else if (isSlotEnd(cursor)) {
      depth--
      if (depth === 0) {
        return cursor
      }
    }
    cursor = cursor.nextSibling
  }

  const owner = start.ownerDocument ?? document
  const end = owner.createComment(SLOT_END)
  if (start.parentNode) {
    start.parentNode.insertBefore(end, start.nextSibling)
  }
  return end
}

/**
 * Resolve a compiler template path. The compiler can use physical child indices
 * while all resolutions still precede the clone's dynamic bindings. Hydration
 * must retain logical slot matching even when that compiler hint is present.
 */
export function resolvePath(root: Node, path: number[], freshTemplate = false): Node | null {
  const expected = (root as HydratedTemplateNode)[HYDRATED_TEMPLATE_NODE] ?? null
  // Fresh element clones need only sibling links. Keep fragment claims and
  // template content off the common path without reading content getters.
  if (!freshTemplate || expected || (root.nodeType === NodeType.Fragment && claimedNodes(root))) {
    return resolveLogicalPath(root, expected, path)
  }
  return resolvePhysicalPath(root, path)
}

/** @internal Only for nodes just returned by this runtime's template factory.
 * Entering hydration installs the claim table before any factory can claim
 * a server node. Keep using the full resolver after that, even for a range
 * whose outer hydration frame has already finished. Applications without
 * hydration can drop logical slot matching altogether.
 */
export function __fictTemplatePath(root: Node, path: number[]): Node | null {
  if (claims) return resolvePath(root, path, true)
  return resolvePhysicalPath(root, path)
}

function resolvePhysicalPath(root: Node, path: number[]): Node | null {
  let current: Node | null = root
  for (let i = 0; i < path.length; i++) {
    const index = path[i]!
    const childRoot: Node =
      'content' in current ? (getTemplateContentRoot(current) ?? current) : current
    if (index < 0 || !Number.isInteger(index)) return null
    current = childRoot.firstChild
    for (let offset = 0; current && offset < index; offset++) {
      current = current.nextSibling
    }
    if (!current) return null
  }
  return current
}

function resolveLogicalPath(root: Node, expected: Node | null, path: number[]): Node | null {
  let current: Node | null = root
  for (const index of path) {
    if (index < 0 || !Number.isInteger(index)) return null
    current = resolveLogicalChild(current, expected, index)
    if (!current) return null
    if (expected) expected = (current as HydratedTemplateNode)[HYDRATED_TEMPLATE_NODE]!
  }
  return current
}

// A claimed fragment represents a bounded slice of a live parent. Follow
// its saved identities, even after they move. Ordinary parents can walk
// siblings directly without copying all of their children for every path.
function childCursor(parent: Node) {
  const root = 'content' in parent ? (getTemplateContentRoot(parent) ?? parent) : parent
  const nodes = getHydratedFragmentNodes(root)
  const node: Node | null = nodes ? (nodes[0] ?? null) : root.firstChild
  return { nodes, offset: 0, node }
}

function advance(cursor: ReturnType<typeof childCursor>): void {
  const { node, nodes } = cursor
  if (!node) return
  const end = isSlotStart(node) ? getSlotEnd(node) : node
  if (nodes) {
    if (end !== node) {
      const offset = nodes.indexOf(end, cursor.offset + 1)
      if (offset !== -1) cursor.offset = offset
    }
    cursor.node = nodes[++cursor.offset] ?? null
  } else {
    cursor.node = end.nextSibling
  }
}

function resolveLogicalChild(parent: Node, template: Node | null, index: number): Node | null {
  const actual = childCursor(parent)
  const expected = template && childCursor(template)
  for (let i = 0; actual.node; i++) {
    const rangeStart = actual.node
    const target = expected?.node
    if (expected && !target) return null
    if (target) {
      while (!isHydrationPathCompatible(target, actual.node)) {
        advance(actual)
        if (!actual.node) return null
      }
    }
    if (i === index) {
      if (target) {
        Object.defineProperty(actual.node, HYDRATED_TEMPLATE_NODE, {
          configurable: true,
          value: target,
        })
        if (target.nodeType === 8) {
          takeHydratedInsertStart ??= takeStart
          Object.defineProperty(actual.node, HYDRATED_INSERT_START, {
            configurable: true,
            value: rangeStart,
          })
        }
      }
      return actual.node
    }
    advance(actual)
    if (expected) advance(expected)
  }
  return null
}

function isHydrationPathCompatible(expected: Node, actual: Node): boolean {
  if (expected.nodeType !== actual.nodeType) return false
  if (expected.nodeType === 1) {
    return (
      (expected as Element).localName === (actual as Element).localName &&
      (expected as Element).namespaceURI === (actual as Element).namespaceURI
    )
  }
  if (expected.nodeType === 8) {
    return (expected as Comment).data === (actual as Comment).data
  }
  return true
}

function getTemplateContentRoot(current: Node): DocumentFragment | null {
  // Most nodes can skip both DOM getters. Check the tag before reading
  // content since other elements can expose a property of the same name.
  if (current.nodeType !== 1) return null
  const element = current as Element & { content?: DocumentFragment }
  const content = element.localName === 'template' ? element.content : undefined
  return content?.nodeType === NodeType.Fragment ? content : null
}
