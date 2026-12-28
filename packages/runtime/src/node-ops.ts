/**
 * Low-level DOM node helpers shared across runtime modules.
 * Keep template traversal separate to avoid a dependency on hydration state.
 */

import { isDocumentFragmentLike, isNodeLike } from './dom-guards'
import { moveChildBefore } from './dom-move'
import { claims, HYDRATED_FRAGMENT_NODES } from './hydration-claims'
import type { RootContext } from './lifecycle'
import { tryRollback } from './rollback'
import { syncSelectValue } from './select-value'
import type { Cleanup } from './types'

const enum NodeType {
  Fragment = 11,
}

/**
 * Setup can keep JSX, such as `const header = <h1/>`, and insert it again: at the same place when
 * a neighbor changes, or at another one, such as the other branch of a condition. The new place
 * takes it before the old one is cleared.
 *
 * `TAKEN` is the time when a value left a place. A list of nodes has the time of its insertion,
 * and its place only removes the values that did not leave it since then.
 *
 * A fragment is one value, although it is empty after its insertion. `RANGE` still finds its nodes
 * from the fragment and from the last one. `VALUES` has the ranges and the other nodes of a list.
 */
const TAKEN = /* @__PURE__ */ Symbol('fict:taken')
const RANGE = /* @__PURE__ */ Symbol('fict:range')
const VALUES = /* @__PURE__ */ Symbol('fict:values')
interface Taken {
  [TAKEN]?: number
}
interface ValueNode extends Node, Taken {
  [RANGE]?: FragmentRange
}
interface FragmentRange extends Taken {
  fragment: Node
  owner: RootContext | undefined
  /** Only the nodes of the template. Bindings change the other ones. */
  nodes: Node[]
  /** The first node, if a binding can replace it. */
  start?: () => Node
}
type Value = ValueNode | FragmentRange
type ValueList = ValueNode[] & Taken & { [VALUES]?: Value[] | undefined }
let takes = 0

function claimedNodes(node: Node): Node[] | undefined {
  const nodes = (node as DocumentFragment & { [HYDRATED_FRAGMENT_NODES]?: Node[] })[
    HYDRATED_FRAGMENT_NODES
  ]
  return Array.isArray(nodes) ? nodes : undefined
}

export function getHydratedFragmentNodes(node: Node): Node[] | undefined {
  return node.nodeType === NodeType.Fragment ? claimedNodes(node) : undefined
}

// Only call after identifying a fragment. A hydrated fragment can own
// live children even though its physical child list is empty.
export function getFragmentChildNodes(node: Node): Node[] {
  return claimedNodes(node) ?? fragmentNodes(node)
}

/** Call before bindings add nodes to a fragment. */
export function trackFragment(fragment: ValueNode, owner: RootContext | undefined): void {
  const nodes: ValueNode[] = Array.from(fragment.childNodes)
  const last = nodes[nodes.length - 1]
  if (last) last[RANGE] = fragment[RANGE] = { fragment, owner, nodes }
}

// A custom element may have removed a marker while cloning the template.
// Match insert() by giving the binding its own marker at the end.
export function appendSlot(parent: Node, mount: (slot: Comment) => Cleanup): Cleanup {
  const slot = (parent.ownerDocument ?? document).createComment('fict:insert')
  const remove = () => slot.parentNode?.removeChild(slot)
  try {
    parent.appendChild(slot)
    const release = mount(slot)
    return () => {
      try {
        release()
      } finally {
        remove()
      }
    }
  } catch (error) {
    tryRollback(remove, undefined)
    throw error
  }
}

/** For content before a marker, which can be the first node of a fragment. */
export function trackStart(parent: ValueNode, marker: Node, first: () => Node | undefined): void {
  const range = parent[RANGE]
  if (range?.nodes[0] === marker) range.start = () => first() ?? marker
}

// Only multi-node slots need to follow ownership transfers to other ranges.
export function firstCurrentNode(nodes: Node | Node[] | undefined): Node | undefined {
  return Array.isArray(nodes) ? currentNodes(nodes)[0] : nodes
}

function fragmentNodes(fragment: ValueNode): Node[] {
  const range = fragment[RANGE]
  if (range && !fragment.firstChild) returnNodes(range)
  return Array.from(fragment.childNodes)
}

function returnNodes(range: FragmentRange): Node | null | undefined {
  const nodes = rangeNodes(range)
  const parent = nodes[0]?.parentNode
  if (parent) {
    range[TAKEN] = ++takes
    for (const node of nodes) range.fragment.appendChild(node)
  }
  return parent
}

function firstNode({ start, nodes }: FragmentRange): Node {
  return start ? start() : nodes[0]!
}

function rangeNodes(range: FragmentRange): Node[] {
  const nodes: Node[] = []
  const last = range.nodes[range.nodes.length - 1]
  for (let node: Node | null = firstNode(range); node; node = node.nextSibling) {
    nodes.push(node)
    if (node === last) return nodes
  }
  return []
}

/** Call before a value moves. The nodes in a fragment move with it. A shadow root is a place. */
export function takeNode(node: ValueNode): void {
  const parent = node.parentNode
  if (parent && (parent.nodeType !== NodeType.Fragment || (parent as ShadowRoot).host)) {
    node[TAKEN] = ++takes
  }
}

export function takeNodes(nodes: ValueList): void {
  let ranges = false
  for (const node of nodes) {
    takeNode(node)
    if (node[RANGE]) ranges = true
  }
  nodes[TAKEN] = takes
  if (!ranges) return
  const values: Value[] = []
  for (let index = nodes.length - 1; index >= 0; index--) {
    const range = nodes[index]![RANGE]
    const start = range ? nodes.lastIndexOf(firstNode(range), index) : -1
    values.push(start < 0 ? nodes[index]! : range!)
    if (start >= 0) index = start
  }
  nodes[VALUES] = values.reverse()
}

function currentValues(nodes: ValueList): Value[] {
  return (nodes[VALUES] ?? nodes).filter(value => !(value[TAKEN]! > nodes[TAKEN]!))
}

/** The nodes that a place has now: without those that left it, and with those added since. */
export function currentNodes(nodes: ValueList): Node[] {
  return currentValues(nodes).flatMap(value => ('nodeType' in value ? value : rangeNodes(value)))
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
        return getHydratedFragmentNodes(node) ?? fragmentNodes(node)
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
  return insertFreshNode(parent, nodeToInsert, anchorNode, doc)
}

// A newly created node in the target document never needs a focus-preserving move.
export function insertFreshNode(
  parent: Node,
  node: Node,
  anchor: Node | null,
  doc = parent.ownerDocument,
): Node {
  try {
    parent.insertBefore(node, anchor)
    return node
  } catch (e: unknown) {
    return retryWithClone(parent, node, anchor, doc, e)
  }
}

/** A single fresh node has no list ownership or fragment range to transfer. */
export function removeFreshNode(node: Node): void {
  const parent = node.parentNode
  if (parent) {
    parent.removeChild(node)
    syncSelectValue(parent)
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
    if (clone) tryRollback(removeFreshNode, clone)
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
  hydrated?: boolean,
): Node[] {
  if (nodes.length === 0) return []
  // Claimed nodes are at their place, and inner bindings already own some of them.
  if (claims && hydrated && nodes.every(node => node.parentNode === parent)) return nodes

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
      // Some callers use their list again.
      const result = [node]
      takeNodes(result)
      const inserted = insertNodeBefore(parent, node, anchor)
      if (inserted !== node) clones = [inserted]
      syncSelectValue(parent)
      return clones ?? result
    }

    const children = flattenFragments(nodes).filter(Boolean)
    takeNodes(children)
    // Stage fresh nodes together. Retained children must move inside their
    // current parent so a focused subtree never passes through a fragment.
    const fragment =
      doc && !children.some(node => node.parentNode === parent)
        ? doc.createDocumentFragment()
        : null
    children.forEach((child, index) => {
      const inserted = insertNodeBefore(fragment ?? parent, child, fragment ? null : anchor)
      if (inserted === child) return
      children[index] = inserted
      ;(clones ??= []).push(inserted)
    })
    if (fragment) parent.insertBefore(fragment, anchor)
    if (clones) takeNodes(children)

    syncSelectValue(parent)
    return children
  } catch (error) {
    if (clones) tryRollback(removeNodes, clones)
    throw error
  }
}

/**
 * Remove an array of nodes from the DOM.
 */
export function removeNodes(nodes: ValueList): void {
  // A block usually belongs to a single parent. Keep the insertion order
  // of select synchronization without allocating a Set for every row.
  let first: Node | undefined
  let others: Set<Node> | undefined
  const time = nodes[TAKEN]
  const remove = (value: Value) => {
    if (value[TAKEN]! > time!) return
    let parent: Node | null | undefined
    if ('nodeType' in value) {
      parent = value.parentNode
      parent?.removeChild(value)
      if (time !== undefined) value[TAKEN] = ++takes
    } else {
      // Its bindings keep updating a fragment that no place shows, and it can come back.
      if (!value.owner?.destroying && !value.owner?.destroyed) parent = returnNodes(value)
      // The bindings of a destroyed owner have removed the other nodes.
      if (!parent) value.nodes.forEach(remove)
    }
    if (!parent) return
    if (!first) first = parent
    else if (parent !== first) (others ??= new Set()).add(parent)
  }
  for (const value of nodes[VALUES] ?? nodes) remove(value)
  if (first) syncSelectValue(first)
  if (others) for (const parent of others) syncSelectValue(parent)
}
