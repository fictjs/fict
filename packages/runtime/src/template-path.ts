// Only compiled DOM paths need logical slots and insertion markers.
// Keep their state with the resolver, outside ordinary DOM operations.
import { claims, HYDRATED_TEMPLATE_NODE, SLOT_END, SLOT_START } from './hydration'
import { getHydratedFragmentNodes } from './node-ops'
import { scopeHost } from './resume-context'

const HYDRATED_INSERT_START = /* @__PURE__ */ Symbol('fict:hydration-insert-start')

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

function isSlotStart(node: Node | null): node is Comment {
  return !!(node && node.nodeType === 8 && (node as Comment).data === SLOT_START)
}

function isSlotEnd(node: Node | null): node is Comment {
  return !!(node && node.nodeType === 8 && (node as Comment).data === SLOT_END)
}

// The marker in front of a compiled fragment's own nodes, in server output and
// in a fragment claimed from it. Its paths start after that marker.
function startsWithSlot(parent: Node, first: Node | null): first is Comment {
  return parent.nodeType === 11 && isSlotStart(first)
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
  if (!freshTemplate || expected || getHydratedFragmentNodes(root)) {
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
    if (scopeHost && startsWithSlot(childRoot, current)) current = current.nextSibling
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
  const first: Node | null = nodes ? (nodes[0] ?? null) : root.firstChild
  if ((nodes || scopeHost) && startsWithSlot(root, first)) {
    return { nodes, offset: 1, node: first.nextSibling as Node | null }
  }
  return { nodes, offset: 0, node: first }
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

function splitText({ node, nodes, offset }: ReturnType<typeof childCursor>, prefix: string): void {
  const text = node as Text
  const dynamic = text.data.startsWith(prefix) && text.data.slice(prefix.length)
  if (!dynamic) return
  text.data = prefix
  const rest = text.ownerDocument.createTextNode(dynamic)
  text.parentNode?.insertBefore(rest, text.nextSibling)
  nodes?.splice(offset + 1, 0, rest)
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
      // HTML parsing joins static text with the dynamic text inserted after it.
      if (target.nodeType === 3 && target.nextSibling?.nodeType === 8) {
        splitText(actual, (target as Text).data)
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
  return content?.nodeType === 11 ? content : null
}
