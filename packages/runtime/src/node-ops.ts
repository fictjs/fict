/**
 * Low-level DOM node helpers shared across runtime modules.
 * Keep this file dependency-free to avoid module cycles.
 */

import { isDocumentFragmentLike, isNodeLike } from './dom-guards'
import { moveChildBefore } from './dom-move'
import { HYDRATED_TEMPLATE_NODE } from './hydration'
import { syncSelectValue } from './select-value'

const HYDRATED_FRAGMENT_NODES = Symbol.for('fict:hydration-fragment-nodes')
const HYDRATED_INSERT_START = Symbol('fict:hydration-insert-start')
const DOCUMENT_FRAGMENT_NODE = 11

type HydratedFragment = DocumentFragment & { [HYDRATED_FRAGMENT_NODES]?: Node[] }
type HydratedTemplateNode = Node & { [HYDRATED_TEMPLATE_NODE]?: Node }
type HydratedInsertMarker = Node & { [HYDRATED_INSERT_START]?: Node }

/** Consume the first server node skipped while resolving an insertion marker. */
export function takeHydratedInsertStart(marker: Node): Node | undefined {
  const target = marker as HydratedInsertMarker
  const start = target[HYDRATED_INSERT_START]
  delete target[HYDRATED_INSERT_START]
  return start
}

function getHydratedFragmentNodes(node: Node): Node[] | undefined {
  if (node.nodeType !== DOCUMENT_FRAGMENT_NODE) return undefined
  const nodes = (node as HydratedFragment)[HYDRATED_FRAGMENT_NODES]
  return Array.isArray(nodes) ? nodes : undefined
}

function getFragmentChildNodes(node: Node): Node[] {
  return getHydratedFragmentNodes(node) ?? Array.from(node.childNodes)
}

// A fragment empties on insertion. Keep its children as the identities used
// by all subsequent moves and removals, including claimed hydration nodes.
export function flattenFragments(nodes: Node[]): Node[] {
  return nodes.some(node => node?.nodeType === DOCUMENT_FRAGMENT_NODE)
    ? nodes.flatMap(node =>
        node?.nodeType === DOCUMENT_FRAGMENT_NODE ? getFragmentChildNodes(node) : node,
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
        return getFragmentChildNodes(node as Node)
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
  try {
    moveChildBefore(parent, nodeToInsert, anchorNode)
    return nodeToInsert
  } catch (e: unknown) {
    if (doc) {
      try {
        const clone = doc.importNode(nodeToInsert, true)
        parent.insertBefore(clone, anchorNode)
        return clone
      } catch {
        // Clone fallback failed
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
  // Single node optimization - direct insertion
  if (nodes.length === 1) {
    const node = nodes[0]!
    if (node === undefined || node === null) return []
    if (node.nodeType === DOCUMENT_FRAGMENT_NODE) {
      return insertNodesBefore(parent, getFragmentChildNodes(node), anchor)
    }
    const inserted = insertNodeBefore(parent, node, anchor)
    syncSelectValue(parent)
    return [inserted]
  }

  const children = flattenFragments(nodes)
  // Stage fresh nodes together. Retained children must move inside their
  // current parent so a focused subtree never passes through a fragment.
  const fragment =
    doc && !children.some(node => node?.parentNode === parent) ? doc.createDocumentFragment() : null
  const insertedNodes: Node[] = []
  for (const child of children) {
    if (child)
      insertedNodes.push(insertNodeBefore(fragment ?? parent, child, fragment ? null : anchor))
  }
  if (fragment) parent.insertBefore(fragment, anchor)

  syncSelectValue(parent)
  return insertedNodes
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
  let current: Node | null = root
  let expected: Node | null = (root as HydratedTemplateNode)[HYDRATED_TEMPLATE_NODE] ?? null
  if (freshTemplate && !expected && !getHydratedFragmentNodes(root)) {
    for (let i = 0; i < path.length; i++) {
      const index = path[i]!
      const childRoot: Node = getTemplateContentRoot(current) ?? current
      if (index < 0 || !Number.isInteger(index)) return null
      current = childRoot.firstChild
      for (let offset = 0; current && offset < index; offset++) {
        current = current.nextSibling
      }
      if (!current) return null
    }
    return current
  }
  for (const index of path) {
    if (!current) return null
    current = expected
      ? getHydratedChildAtPathIndex(current, expected, index)
      : getChildAtPathIndex(current, index)
    expected = expected ? getChildAtPathIndex(expected, index) : null
    if (!current) {
      return null
    }
  }
  return current
}

function getHydratedChildAtPathIndex(current: Node, expected: Node, index: number): Node | null {
  const actualChildren = getLogicalChildren(current)
  const expectedChildren = getLogicalChildren(expected)
  let actualIndex = 0
  for (let expectedIndex = 0; expectedIndex <= index; expectedIndex += 1) {
    const expectedChild = expectedChildren[expectedIndex]
    if (!expectedChild) return null
    const rangeStart = actualChildren[actualIndex]
    while (
      actualIndex < actualChildren.length &&
      !isHydrationPathCompatible(expectedChild, actualChildren[actualIndex]!)
    ) {
      actualIndex += 1
    }
    if (actualIndex >= actualChildren.length) return null
    if (expectedIndex === index) {
      const actual = attachHydratedTemplateNode(actualChildren[actualIndex]!, expectedChild)
      if (expectedChild.nodeType === 8 && rangeStart) {
        Object.defineProperty(actual, HYDRATED_INSERT_START, {
          configurable: true,
          value: rangeStart,
        })
      }
      return actual
    }
    actualIndex += 1
  }
  return null
}

function attachHydratedTemplateNode(actual: Node, expected: Node): Node {
  Object.defineProperty(actual as HydratedTemplateNode, HYDRATED_TEMPLATE_NODE, {
    configurable: true,
    value: expected,
  })
  return actual
}

function getLogicalChildren(current: Node): Node[] {
  const childRoot = getTemplateContentRoot(current) ?? current
  const children = getHydratedFragmentNodes(childRoot) ?? Array.from(childRoot.childNodes)
  const logical: Node[] = []
  for (let index = 0; index < children.length; index += 1) {
    const child = children[index]!
    logical.push(child)
    if (isSlotStart(child)) {
      const endIndex = children.indexOf(getSlotEnd(child as Comment), index + 1)
      if (endIndex !== -1) index = endIndex
    }
  }
  return logical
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

function getChildAtPathIndex(current: Node, index: number): Node | null {
  const childRoot = getTemplateContentRoot(current) ?? current
  const hydratedNodes = getHydratedFragmentNodes(childRoot)
  if (hydratedNodes) {
    let currentIndex = 0
    for (let offset = 0; offset < hydratedNodes.length; offset += 1) {
      const child = hydratedNodes[offset]!
      if (currentIndex === index) return child
      if (isSlotStart(child)) {
        const end = getSlotEnd(child)
        const endOffset = hydratedNodes.indexOf(end, offset + 1)
        if (endOffset !== -1) {
          offset = endOffset
        }
        currentIndex += 1
        continue
      }
      currentIndex += 1
    }
    return null
  }

  let child: Node | null = childRoot.firstChild
  let currentIndex = 0
  while (child) {
    if (currentIndex === index) return child
    if (isSlotStart(child)) {
      const end = getSlotEnd(child as Comment)
      child = end.nextSibling
      currentIndex++
      continue
    }
    currentIndex++
    child = child.nextSibling
  }
  return null
}

function getTemplateContentRoot(current: Node): DocumentFragment | null {
  // Most nodes can skip both DOM getters. Check the tag before reading
  // content since other elements can expose a property of the same name.
  if (!('content' in current) || current.nodeType !== 1) return null
  const element = current as Element & { content?: DocumentFragment }
  const content = element.localName === 'template' ? element.content : undefined
  return content?.nodeType === DOCUMENT_FRAGMENT_NODE ? content : null
}
