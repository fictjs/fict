// Only compiled DOM paths need logical slots and insertion markers.
// Keep hydration logical matching gated on `claims` and out of public index.js.
import { claims, HYDRATED_TEMPLATE_NODE, SLOT_END, SLOT_START } from './hydration-claims'
import { getHydratedFragmentNodes } from './node-ops'
import { scopeHost } from './resume-context'

type HydratedTemplateNode = Node & { [HYDRATED_TEMPLATE_NODE]?: Node }
const HYDRATED_INSERT_START = /* @__PURE__ */ Symbol('fict:hydration-insert-start')
type HydratedInsertMarker = Node & { [HYDRATED_INSERT_START]?: Node }

export function takeHydratedInsertStart(marker: Node): Node | undefined {
  const target = marker as HydratedInsertMarker
  const start = target[HYDRATED_INSERT_START]
  delete target[HYDRATED_INSERT_START]
  return start
}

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
    if (isSlotStart(cursor)) depth++
    else if (isSlotEnd(cursor) && --depth === 0) return cursor
    cursor = cursor.nextSibling
  }
  const end = (start.ownerDocument ?? document).createComment(SLOT_END)
  start.parentNode?.insertBefore(end, start.nextSibling)
  return end
}

function getTemplateContentRoot(current: Node): DocumentFragment | null {
  if (current.nodeType !== 1) return null
  const content =
    (current as Element).localName === 'template'
      ? (current as HTMLTemplateElement).content
      : undefined
  return content?.nodeType === 11 ? content : null
}

function childCursor(parent: Node) {
  const root = getTemplateContentRoot(parent) ?? parent
  const nodes = getHydratedFragmentNodes(root)
  const first: Node | null = nodes ? (nodes[0] ?? null) : root.firstChild
  return (nodes || scopeHost) && root.nodeType === 11 && isSlotStart(first)
    ? { nodes, offset: 1, node: first.nextSibling as Node | null }
    : { nodes, offset: 0, node: first }
}

function advanceCursor(cursor: ReturnType<typeof childCursor>): void {
  const { node, nodes } = cursor
  if (!node) return
  const end = isSlotStart(node) ? getSlotEnd(node) : node
  if (nodes) {
    if (end !== node) {
      const offset = nodes.indexOf(end, cursor.offset + 1)
      if (offset !== -1) cursor.offset = offset
    }
    cursor.node = nodes[++cursor.offset] ?? null
  } else cursor.node = end.nextSibling
}

function isPathCompatible(expected: Node, actual: Node): boolean {
  if (expected.nodeType !== actual.nodeType) return false
  if (expected.nodeType === 1) {
    return (
      (expected as Element).localName === (actual as Element).localName &&
      (expected as Element).namespaceURI === (actual as Element).namespaceURI
    )
  }
  return expected.nodeType !== 8 || (expected as Comment).data === (actual as Comment).data
}

function resolveLogicalChild(parent: Node, template: Node | null, index: number): Node | null {
  const actual = childCursor(parent)
  const expected = template && childCursor(template)
  for (let i = 0; actual.node; i++) {
    const rangeStart = actual.node
    const target = expected?.node
    if (expected && !target) return null
    if (target) {
      while (!isPathCompatible(target, actual.node)) {
        advanceCursor(actual)
        if (!actual.node) return null
      }
      if (target.nodeType === 3 && target.nextSibling?.nodeType === 8) {
        const text = actual.node as Text
        const prefix = (target as Text).data
        const dynamic = text.data.startsWith(prefix) && text.data.slice(prefix.length)
        if (dynamic) {
          text.data = prefix
          const rest = text.ownerDocument.createTextNode(dynamic)
          text.parentNode?.insertBefore(rest, text.nextSibling)
          actual.nodes?.splice(actual.offset + 1, 0, rest)
        }
      }
    }
    if (i === index) {
      if (target) {
        Object.defineProperty(actual.node, HYDRATED_TEMPLATE_NODE, {
          configurable: true,
          value: target,
        })
        if (target.nodeType === 8) {
          Object.defineProperty(actual.node, HYDRATED_INSERT_START, {
            configurable: true,
            value: rangeStart,
          })
        }
      }
      return actual.node
    }
    advanceCursor(actual)
    if (expected) advanceCursor(expected)
  }
  return null
}

/**
 * Resolve a compiler template path. The compiler can use physical child indices
 * while all resolutions still precede the clone's dynamic bindings.
 */
export function resolvePath(root: Node, path: number[], freshTemplate = false): Node | null {
  if (!claims) return resolveClientPath(root, path, freshTemplate ? undefined : getSlotEnd)
  let expectedNode = (root as HydratedTemplateNode)[HYDRATED_TEMPLATE_NODE] ?? null
  if (freshTemplate && !expectedNode && !getHydratedFragmentNodes(root)) {
    return resolveClientPath(root, path)
  }
  let current: Node | null = root
  for (const index of path) {
    if (index < 0 || !Number.isInteger(index)) return null
    current = resolveLogicalChild(current, expectedNode, index)
    if (!current) return null
    if (expectedNode) expectedNode = (current as HydratedTemplateNode)[HYDRATED_TEMPLATE_NODE]!
  }
  return current
}

/** @internal Only for nodes just returned by this runtime's template factory. */
export function __fictTemplatePath(root: Node, path: number[]): Node | null {
  return claims ? resolvePath(root, path, true) : resolveClientPath(root, path)
}

// A fresh client clone has no populated slots to scan. Keep the repair walk
// reachable only from the general resolver and hydration.
function resolveClientPath(root: Node, path: number[], skipSlot?: typeof getSlotEnd): Node | null {
  let current: Node | null = root
  for (let i = 0; i < path.length; i++) {
    const index = path[i]!
    if (index < 0 || !Number.isInteger(index)) return null
    // Most path steps can skip both DOM getters. Only a real template may
    // expose its children through content, which can be a user-defined getter.
    const childRoot: Node =
      'content' in current ? (getTemplateContentRoot(current) ?? current) : current
    current = childRoot.firstChild
    if (scopeHost && childRoot.nodeType === 11 && isSlotStart(current)) {
      current = current.nextSibling
    }
    for (let offset = 0; current && offset < index; offset++) {
      if (skipSlot && isSlotStart(current)) current = skipSlot(current)
      current = current.nextSibling
    }
    if (!current) return null
  }
  return current
}
