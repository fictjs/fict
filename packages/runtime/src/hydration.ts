import { isDev } from './environment'

interface HydrationContext {
  cursor: Node | null
  boundary: Node | null
  owner: Document
  parent: ParentNode & Node
  pendingRepair?: HydrationRepairPlan | undefined
  onIssue?: HydrationIssueHandler | undefined
  strictHydration?: boolean | undefined
}

export type HydrationIssueCode =
  | 'node_missing'
  | 'node_extra'
  | 'node_type_mismatch'
  | 'scope_type_mismatch'
  | 'text_mismatch'

export interface HydrationIssue {
  code: HydrationIssueCode
  message: string
  expected?: string
  actual?: string
  node?: Node | null
}

export type HydrationIssueHandler = (issue: HydrationIssue) => void

export interface HydrationOptions {
  onHydrationIssue?: HydrationIssueHandler | undefined
  strictHydration?: boolean | undefined
}

// Only hydration entry points install these operations. Keeping nested claims
// indirect lets client-only bundles discard the matching and repair code.
// Store functions only: a suspended range can resume after the outer root
// exits, but no context or DOM node should survive through this table.
export let claims: ReturnType<typeof createClaims> | undefined

function createClaims() {
  return {
    // Deferred ranges can claim nodes outside the initial render. A repair
    // can also pause claims without leaving hydration. Sample both states.
    active: isHydratingActive,
    hydrating: __fictIsHydrating,
    repair: finalizePendingHydrationRepair,
    withHydration,
    withHydrationRange,
    claimTemplate,
    claimTextNode,
    claimScope,
    claimMarkers,
  }
}

/** Enter descendants only after __fictEnterHydration or a direct hydration frame. */
export function hydrateChildren<T>(root: ParentNode & Node, fn: () => T): T {
  return claims!.withHydration(root, fn)
}

/** Re-enter a range obtained during hydration, including a deferred boundary. */
export function hydrateRange<T>(
  start: Node | null,
  end: Node | null,
  owner: Document,
  fn: () => T,
): T {
  return claims!.withHydrationRange(start, end, owner, fn)
}

let hydrationDepth = 0

export function __fictEnterHydration(): void {
  claims ??= createClaims()
  hydrationDepth++
}

export function __fictExitHydration(): void {
  hydrationDepth = Math.max(0, hydrationDepth - 1)
}

export function __fictIsHydrating(): boolean {
  return hydrationDepth > 0
}

let currentHydration: HydrationContext | undefined
let hydrationClaimSuppressionDepth = 0
let hydrationFailures: WeakSet<object> | undefined
const HYDRATED_FRAGMENT_NODES = /* @__PURE__ */ Symbol.for('fict:hydration-fragment-nodes')
export const HYDRATED_TEMPLATE_NODE = /* @__PURE__ */ Symbol.for('fict:hydration-template-node')
/** The server puts the nodes of each compiled fragment between these comments. */
export const SLOT_START = 'fict:slot:start'
export const SLOT_END = 'fict:slot:end'
type HydratedFragment = DocumentFragment & { [HYDRATED_FRAGMENT_NODES]?: Node[] }
type HydratedTemplateNode = Node & { [HYDRATED_TEMPLATE_NODE]?: Node }

interface HydrationRepairPlan {
  parent: ParentNode & Node
  nodes: Node[]
  anchor: Node | null
  offset: number
}

function runHydration<T>(context: HydrationContext, fn: () => T): T {
  claims ??= createClaims()
  const previous = currentHydration
  currentHydration = context
  try {
    const result = fn()
    // A failed render may leave unclaimed nodes which the caller still owns.
    removeExtraHydrationNodes(context)
    return result
  } finally {
    currentHydration = previous
  }
}

export function withHydration<T>(
  root: ParentNode & Node,
  fn: () => T,
  options: HydrationOptions = {},
  inheritOptions = true,
): T {
  const owner = root.ownerDocument ?? document
  const parent = inheritOptions ? currentHydration : undefined
  const context: HydrationContext = {
    cursor: root.firstChild,
    boundary: null,
    owner,
    parent: root,
    onIssue: options.onHydrationIssue ?? parent?.onIssue,
    strictHydration: options.strictHydration ?? parent?.strictHydration,
  }
  return runHydration(context, fn)
}

export function withHydrationRange<T>(
  start: Node | null,
  end: Node | null,
  owner: Document,
  fn: () => T,
  options: HydrationOptions = {},
): T {
  const parent = currentHydration
  const rangeParent =
    ((end?.parentNode ?? start?.parentNode ?? parent?.parent) as (ParentNode & Node) | null) ??
    owner.createDocumentFragment()
  const context: HydrationContext = {
    cursor: start,
    boundary: end,
    owner,
    parent: rangeParent,
    onIssue: options.onHydrationIssue ?? parent?.onIssue,
    strictHydration: options.strictHydration ?? parent?.strictHydration,
  }
  return runHydration(context, fn)
}

/** A DOM property can own the entire child list without producing child VNodes. */
export function claimPropertyContents(parent: Node): void {
  const context = currentHydration
  if (context?.parent === parent) context.cursor = context.boundary
}

export function claimNodes(templateRoot: Node, fallback: () => Node): Node {
  const ctx = currentHydration
  if (!ctx || hydrationClaimSuppressionDepth > 0) return fallback()
  return claims!.claimTemplate(ctx, templateRoot, fallback)
}

function claimTemplate(ctx: HydrationContext, templateRoot: Node, fallback: () => Node): Node {
  const isFragment = templateRoot.nodeType === 11
  const shape = (templateRoot as ShapedNode)[SHAPE] ?? shapeOf(templateRoot)
  const range =
    isFragment && !ctx.pendingRepair
      ? claimMarkers(ctx, SLOT_START, SLOT_END, 'fragment', false)
      : null
  if (range) {
    const fragment = hydratedRangeFragment(range.start, range.end) as HydratedFragment
    const nodes = fragment[HYDRATED_FRAGMENT_NODES]!
    if (matchesChildren(shape[2], range.start.nextSibling, range.end, false)) {
      return attachHydrationTemplate(fragment, templateRoot, shape)
    }
    const repair = captureHydrationRepairPlan(ctx, range.start, nodes.length)
    emitHydrationIssue(ctx, {
      code: 'node_type_mismatch',
      message: '[fict/hydration] Hydrated DOM nodes do not match the expected template fragment.',
      expected: describeNode(templateRoot),
      actual: describeNode(range.start),
      node: range.start,
    })
    return mountFallback(ctx, fallback(), repair)
  }
  if (ctx.pendingRepair) {
    const repair = ctx.pendingRepair
    const fallbackNode = fallback()
    ctx.pendingRepair = undefined
    return mountFallback(ctx, fallbackNode, repair)
  }
  if (!ctx.cursor) {
    const repair = captureHydrationRepairPlan(ctx, null, 0)
    emitHydrationIssue(ctx, {
      code: 'node_missing',
      message: '[fict/hydration] Missing DOM node while claiming hydrated template output.',
      expected: describeNode(templateRoot),
      actual: null,
      node: null,
    })
    return mountFallback(ctx, fallback(), repair)
  }

  const count = isFragment ? templateRoot.childNodes.length : 1
  if (count === 0) return fallback()

  const claimed: Node[] = []
  let cursor: Node | null = ctx.cursor
  for (let i = 0; i < count; i++) {
    const expected = isFragment ? templateRoot.childNodes.item(i) : templateRoot
    if (!cursor || cursor === ctx.boundary) {
      const repair = captureHydrationRepairPlan(ctx, claimed[0] ?? null, claimed.length)
      emitHydrationIssue(ctx, {
        code: 'node_missing',
        message: '[fict/hydration] Hydrated DOM ended before the expected template output.',
        expected: expected ? describeNode(expected) : describeNode(templateRoot),
        actual: null,
        node: null,
      })
      return mountFallback(ctx, fallback(), repair)
    }
    const root = isFragment ? shape[2][i]! : shape
    if (expected && !matchesChildren([root], cursor, cursor.nextSibling, false)) {
      const repair = captureHydrationRepairPlan(ctx, claimed[0] ?? cursor, count)
      emitHydrationIssue(ctx, {
        code: 'node_type_mismatch',
        message: '[fict/hydration] Hydrated DOM node does not match the expected template.',
        expected: describeNode(expected),
        actual: describeNode(cursor),
        node: cursor,
      })
      return mountFallback(ctx, fallback(), repair)
    }
    claimed.push(cursor)
    cursor = cursor.nextSibling
  }

  ctx.cursor = cursor

  return attachHydrationTemplate(
    isFragment ? createHydratedFragment(ctx.owner, claimed) : claimed[0]!,
    templateRoot,
    shape,
  )
}

/** The name, the text or comment data and the children of a node in a template. */
type Shape = [name: string, value: string | null, children: Shape[]]
const SHAPE = /* @__PURE__ */ Symbol()
type ShapedNode = Node & { [SHAPE]?: Shape }

function shapeOf(node: Node): Shape {
  const children: Shape[] = []
  for (let child = node.firstChild; child; child = child.nextSibling) children.push(shapeOf(child))
  return [node.nodeName, node.nodeValue, children]
}

/** Static content is only compared until the server's nodes match it for the first time. */
function keepsMarker(shape: Shape): boolean {
  if (!shape[2].filter(keepsMarker).length) shape[2] = []
  return shape[2].length > 0 || shape[0] === '#comment'
}

/**
 * Whether the server nodes from `node` to `end` contain the children of a template. HTML parsing
 * moves what may not stand in its place: a row gets a <tbody>, and a list ends the paragraph
 * around it. Other nodes stand before an insertion marker or in a nested range. An element can
 * contain additional ones, but no marker after the last child.
 */
function matchesChildren(
  children: Shape[],
  node: Node | null,
  end: Node | null,
  inElement: boolean,
): boolean {
  let index = 0
  let depth = 0
  for (; node !== end; node = node!.nextSibling) {
    const name = node!.nodeName
    const data = name === '#comment' ? node!.nodeValue : undefined
    if (data === SLOT_END) depth--
    if (!depth) {
      const child = children[index]
      if (child && child[0] === name && (data === undefined || data === child[1])) {
        if (child[2].length && !matchesChildren(child[2], node!.firstChild, null, true))
          return false
        index++
      } else if (inElement ? !child && data === '' : child?.[0] !== '#comment') return false
    }
    if (data === SLOT_START) depth++
  }
  return index === children.length
}

function attachHydrationTemplate<T extends Node>(
  node: T,
  templateRoot: ShapedNode,
  shape: Shape,
): T {
  if (!templateRoot[SHAPE]) {
    shape[2].filter(keepsMarker)
    templateRoot[SHAPE] = shape
  }
  Object.defineProperty(node as HydratedTemplateNode, HYDRATED_TEMPLATE_NODE, {
    configurable: true,
    value: templateRoot,
  })
  return node
}

export function claimText(value: string, fallback: () => Text): Text {
  const ctx = currentHydration
  if (!ctx || hydrationClaimSuppressionDepth > 0) return fallback()
  return claims!.claimTextNode(ctx, value, fallback)
}

function claimTextNode(ctx: HydrationContext, value: string, fallback: () => Text): Text {
  if (ctx.pendingRepair) {
    const repair = ctx.pendingRepair
    const fallbackNode = fallback()
    ctx.pendingRepair = undefined
    return mountFallback(ctx, fallbackNode, repair) as Text
  }
  // HTML serialization omits empty text nodes. Materialize the client slot
  // without consuming its next sibling; range validation still detects extras.
  if (value === '' && (ctx.cursor?.nodeType !== 3 || (ctx.cursor as Text).data !== '')) {
    return mountFallback(ctx, fallback(), captureHydrationRepairPlan(ctx, ctx.cursor, 0)) as Text
  }
  if (!ctx.cursor || ctx.cursor === ctx.boundary) {
    const repair = captureHydrationRepairPlan(ctx, null, 0)
    emitHydrationIssue(ctx, {
      code: 'node_missing',
      message: '[fict/hydration] Missing text node while hydrating.',
      expected: '#text',
      actual: null,
      node: null,
    })
    return mountFallback(ctx, fallback(), repair) as Text
  }
  if (ctx.cursor.nodeType !== 3) {
    const repair = captureHydrationRepairPlan(ctx, ctx.cursor, 1)
    emitHydrationIssue(ctx, {
      code: 'node_type_mismatch',
      message: '[fict/hydration] Hydrated DOM node is not a text node.',
      expected: '#text',
      actual: describeNode(ctx.cursor),
      node: ctx.cursor,
    })
    return mountFallback(ctx, fallback(), repair) as Text
  }

  const text = ctx.cursor as Text
  if (text.data !== value) {
    const repair = captureHydrationRepairPlan(ctx, text, 1)
    emitHydrationIssue(ctx, {
      code: 'text_mismatch',
      message: '[fict/hydration] Hydrated text content does not match client output.',
      expected: value,
      actual: text.data,
      node: text,
    })
    if (text.parentNode !== repair.parent || text.nextSibling !== repair.anchor) {
      return mountFallback(ctx, ctx.owner.createTextNode(value), repair) as Text
    }
    text.data = value
    ctx.cursor = repair.anchor
    return text
  }
  ctx.cursor = text.nextSibling
  return text
}

/**
 * Claim a nested resumable component host without hydrating its descendants.
 *
 * Parent scopes and child scopes resume independently. When a parent resumes,
 * a child host in its hydration range therefore belongs to a different root
 * and must remain opaque. Only internal hosts with a non-empty scope id, an
 * independent resume entry, and an exact component identity match are
 * claimable; a different identity is a hydration mismatch and falls back to
 * the normal replacement path.
 */
export function claimResumableScopeHost(expectedType: string): Element | null {
  const ctx = currentHydration
  if (!ctx || hydrationClaimSuppressionDepth > 0 || ctx.pendingRepair) return null
  return claims!.claimScope(ctx, expectedType)
}

function claimScope(ctx: HydrationContext, expectedType: string): Element | null {
  const cursor = ctx.cursor
  if (!cursor || cursor === ctx.boundary || cursor.nodeType !== 1) {
    return null
  }

  const host = cursor as Element
  if (
    host.localName.toLowerCase() !== 'fict-host' ||
    !host.hasAttribute('data-fict-host') ||
    !host.getAttribute('data-fict-s') ||
    !host.getAttribute('data-fict-h')
  ) {
    return null
  }

  const actualType = host.getAttribute('data-fict-t')
  if (actualType !== expectedType) {
    const repair = captureHydrationRepairPlan(ctx, host, 1)
    emitHydrationIssue(ctx, {
      code: 'scope_type_mismatch',
      message:
        '[fict/hydration] Resumable scope host does not match the expected component identity.',
      expected: expectedType,
      actual: actualType ?? '<missing>',
      node: host,
    })
    ctx.pendingRepair = repair
    return null
  }

  ctx.cursor = host.nextSibling
  return host
}

/**
 * Eager hosts are transparent, positionally matched containers. Their descendants
 * are checked normally; function names are only diagnostics and may change when
 * server and client bundles are independently minified. Only opaque resumable
 * hosts need the stable component identity contract above.
 */
export function claimEagerComponentHost(): Element | null {
  const ctx = currentHydration
  if (!ctx || hydrationClaimSuppressionDepth > 0 || ctx.pendingRepair) return null
  const cursor = ctx.cursor
  if (!cursor || cursor === ctx.boundary || cursor.nodeType !== 1) return null
  const host = cursor as Element
  if (
    host.localName.toLowerCase() !== 'fict-host' ||
    !host.hasAttribute('data-fict-host') ||
    !host.getAttribute('data-fict-s') ||
    host.hasAttribute('data-fict-h')
  )
    return null
  ctx.cursor = host.nextSibling
  return host
}

/** Eager SSR components use transparent ranges, including in tables and foreign content. */
export function claimEagerComponentRange(): { start: Comment; end: Comment } | null {
  return claimMarkerRange('fict:component-start', 'fict:component-end', 'component', false)
}

/** Claim a balanced server Suspense range without moving its live DOM. */
export function claimSuspenseRange(): { start: Comment; end: Comment } | null {
  return claimMarkerRange('fict:suspense-start', 'fict:suspense-end', 'Suspense', true)
}

/** Server content has a range for each reactive child, but nodes that a repair creates do not. */
export function claimChildRange(parent: Node): { start: Comment; end: Comment } | null {
  return claimMarkerRange(
    'fict:child-start',
    'fict:child',
    'reactive child',
    parent.nodeType === 11 || currentHydration?.parent === parent,
  )
}

export function claimVNodeRange(): { start: Comment; end: Comment } | null {
  return claimMarkerRange('fict:vnode-start', 'fict:vnode-end', 'VNode', true)
}

export function claimConditionalRange(): { start: Comment; end: Comment } | null {
  return claimMarkerRange('fict:cond:start', 'fict:cond:end', 'conditional', true)
}

export function claimErrorBoundaryRange(): { start: Comment; end: Comment } | null {
  const start = currentHydration?.cursor
  // Streamed error boundaries use the shared patch protocol's range markers.
  const streamed =
    start?.nodeType === 8 && (start as Comment).data.startsWith('fict:suspense-start:')
  return streamed
    ? claimMarkerRange('fict:suspense-start', 'fict:suspense-end', 'ErrorBoundary', true)
    : claimMarkerRange('fict:error-boundary-start', 'fict:error-boundary', 'ErrorBoundary', true)
}

function claimMarkerRange(
  startPrefix: string,
  endPrefix: string,
  label: string,
  required: boolean,
): { start: Comment; end: Comment } | null {
  const ctx = currentHydration
  if (!ctx || hydrationClaimSuppressionDepth > 0 || ctx.pendingRepair) return null
  return claims!.claimMarkers(ctx, startPrefix, endPrefix, label, required)
}

function claimMarkers(
  ctx: HydrationContext,
  startPrefix: string,
  endPrefix: string,
  label: string,
  required: boolean,
): { start: Comment; end: Comment } | null {
  const start = ctx.cursor
  const isMarker = (data: string, prefix: string) =>
    data === prefix || data.startsWith(`${prefix}:`)
  if (!required && !(start?.nodeType === 8 && isMarker((start as Comment).data, startPrefix)))
    return null
  if (start?.nodeType === 8 && isMarker((start as Comment).data, startPrefix)) {
    const endings: string[] = []
    for (
      let cursor: Node | null = start;
      cursor && cursor !== ctx.boundary;
      cursor = cursor.nextSibling
    ) {
      if (cursor.nodeType !== 8) continue
      const data = (cursor as Comment).data
      if (isMarker(data, startPrefix)) endings.push(endPrefix + data.slice(startPrefix.length))
      else if (isMarker(data, endPrefix)) {
        if (endings.pop() !== data) break
        if (!endings.length) {
          ctx.cursor = cursor.nextSibling
          return { start: start as Comment, end: cursor as Comment }
        }
      }
    }
  }
  const repair = captureHydrationRepairPlan(ctx, start, Number.POSITIVE_INFINITY)
  emitHydrationIssue(ctx, {
    code: 'node_type_mismatch',
    message: `[fict/hydration] Missing or unbalanced server ${label} markers.`,
    expected: `a matching ${label} start/end range`,
    actual: start ? describeNode(start) : null,
    node: start,
  })
  ctx.pendingRepair = repair
  return null
}

/** Represent claimed live nodes using the existing hydration fragment ABI. */
export function hydratedRangeFragment(start: Comment, end: Comment): DocumentFragment {
  const nodes: Node[] = []
  for (let cursor: Node | null = start; cursor; cursor = cursor.nextSibling) {
    nodes.push(cursor)
    if (cursor === end) break
  }
  return createHydratedFragment(start.ownerDocument, nodes)
}

/** Gather fragment claims while leaving the live server nodes in their parent. */
export function hydrateFragment(owner: Document, render: () => void): DocumentFragment {
  const ctx = currentHydration!
  const offset = ctx.cursor ? childOffset(ctx.parent, ctx.cursor) : ctx.parent.childNodes.length
  render()
  const nodes: Node[] = []
  for (
    let cursor: ChildNode | null = ctx.parent.childNodes.item(offset);
    cursor && cursor !== ctx.cursor;
    cursor = cursor.nextSibling
  ) {
    nodes.push(cursor)
  }
  return createHydratedFragment(owner, nodes)
}

export function isHydrationFailure(value: unknown): boolean {
  return hydrationFailures?.has(value as object) ?? false
}

export function isHydratingActive(): boolean {
  return currentHydration !== undefined && hydrationClaimSuppressionDepth === 0
}

/** Build a new view without claiming DOM owned by the enclosing hydration frame. */
export function withoutHydrationClaims<T>(fn: () => T): T {
  hydrationClaimSuppressionDepth++
  try {
    return fn()
  } finally {
    hydrationClaimSuppressionDepth--
  }
}

/** @internal Complete a scope-mismatch repair at the component invocation boundary. */
export function getPendingHydrationRepairToken(): object | null {
  // Descendants built for an enclosing repair cannot claim or finish its token.
  if (hydrationClaimSuppressionDepth > 0) return null
  return currentHydration?.pendingRepair ?? null
}

/** @internal Build a mismatched component subtree without claiming nodes from its server host. */
export function suppressHydrationClaimsForPendingRepair(token: object | null): () => void {
  const ctx = currentHydration
  if (!ctx || !token || ctx.pendingRepair !== token) return () => {}

  hydrationClaimSuppressionDepth += 1
  let restored = false
  return () => {
    if (restored) return
    restored = true
    hydrationClaimSuppressionDepth = Math.max(0, hydrationClaimSuppressionDepth - 1)
  }
}

/** @internal */
export function finalizePendingHydrationRepair(token: object | null, fallbackNode: Node): Node {
  const ctx = currentHydration
  if (!ctx || !token || ctx.pendingRepair !== token) return fallbackNode

  const repair = ctx.pendingRepair
  ctx.pendingRepair = undefined
  return mountFallback(ctx, fallbackNode, repair)
}

/** @internal Preserve the server range while a mismatched component is suspended. */
export function abandonPendingHydrationRepair(token: object | null): void {
  const ctx = currentHydration
  if (!ctx || !token || ctx.pendingRepair !== token) return

  const repair = ctx.pendingRepair
  ctx.pendingRepair = undefined
  if (repair.anchor?.parentNode === repair.parent) {
    ctx.cursor = repair.anchor
    return
  }
  for (let index = repair.nodes.length - 1; index >= 0; index -= 1) {
    const node = repair.nodes[index]!
    if (node.parentNode === repair.parent) {
      ctx.cursor = node.nextSibling
      return
    }
  }
  ctx.cursor = repair.parent.childNodes.item(
    Math.min(repair.offset, repair.parent.childNodes.length),
  )
}

function removeExtraHydrationNodes(ctx: HydrationContext): void {
  if (ctx.pendingRepair) {
    const repair = ctx.pendingRepair
    ctx.pendingRepair = undefined
    removeRepairNodes(repair)
    ctx.cursor =
      repair.anchor?.parentNode === repair.parent
        ? repair.anchor
        : repair.parent.childNodes.item(Math.min(repair.offset, repair.parent.childNodes.length))
  }
  if (!ctx.cursor || ctx.cursor === ctx.boundary) return

  const repair = captureHydrationRepairPlan(ctx, ctx.cursor, Number.POSITIVE_INFINITY)

  emitHydrationIssue(ctx, {
    code: 'node_extra',
    message: '[fict/hydration] Hydrated DOM contains extra server-rendered nodes.',
    actual: describeNode(ctx.cursor),
    node: ctx.cursor,
  })

  removeRepairNodes(repair)
  ctx.cursor = ctx.boundary
}

function mountFallback(
  ctx: HydrationContext,
  fallbackNode: Node,
  repair: HydrationRepairPlan,
): Node {
  const fallbackFragmentNodes =
    fallbackNode.nodeType === 11 ? Array.from(fallbackNode.childNodes) : null

  removeRepairNodes(repair)

  const anchor =
    repair.anchor?.parentNode === repair.parent
      ? repair.anchor
      : repair.parent.childNodes.item(Math.min(repair.offset, repair.parent.childNodes.length))
  repair.parent.insertBefore(fallbackNode, anchor)
  ctx.cursor = anchor
  if (fallbackFragmentNodes) {
    return createHydratedFragment(ctx.owner, fallbackFragmentNodes)
  }
  return fallbackNode
}

function removeRepairNodes(repair: HydrationRepairPlan): void {
  for (const node of repair.nodes) {
    if (node.parentNode === repair.parent) {
      repair.parent.removeChild(node)
    }
  }
}

function captureHydrationRepairPlan(
  ctx: HydrationContext,
  replaceStart: Node | null,
  removeCount: number,
): HydrationRepairPlan {
  const parent =
    ((replaceStart?.parentNode ?? ctx.boundary?.parentNode ?? ctx.parent) as
      | (ParentNode & Node)
      | null) ?? ctx.parent
  const offset = replaceStart
    ? childOffset(parent, replaceStart)
    : ctx.boundary?.parentNode === parent
      ? childOffset(parent, ctx.boundary)
      : parent.childNodes.length
  const nodes: Node[] = []
  let cursor = replaceStart
  while (cursor && cursor !== ctx.boundary && nodes.length < removeCount) {
    nodes.push(cursor)
    cursor = cursor.nextSibling
  }
  return {
    parent,
    nodes,
    anchor: replaceStart ? cursor : ctx.boundary,
    offset: offset < 0 ? parent.childNodes.length : offset,
  }
}

function childOffset(parent: ParentNode, node: Node): number {
  let offset = 0
  for (let cursor = parent.firstChild; cursor; cursor = cursor.nextSibling) {
    if (cursor === node) return offset
    offset += 1
  }
  return -1
}

function createHydratedFragment(owner: Document, nodes: Node[]): DocumentFragment {
  const fragment = owner.createDocumentFragment() as HydratedFragment
  Object.defineProperty(fragment, HYDRATED_FRAGMENT_NODES, {
    configurable: true,
    value: nodes,
  })
  return fragment
}

function emitHydrationIssue(
  ctx: HydrationContext,
  issue: Omit<HydrationIssue, 'actual'> & { actual?: string | null },
): void {
  const normalized: HydrationIssue = {
    code: issue.code,
    message: issue.message,
  }
  if (issue.expected !== undefined) {
    normalized.expected = issue.expected
  }
  if (issue.actual !== undefined && issue.actual !== null) {
    normalized.actual = issue.actual
  }
  if (issue.node !== undefined) {
    normalized.node = issue.node
  }
  ctx.onIssue?.(normalized)
  if (isDev && typeof console !== 'undefined' && typeof console.warn === 'function') {
    console.warn(normalized.message)
  }
  if (ctx.strictHydration) {
    const error = new Error(normalized.message) as Error & { issue?: HydrationIssue }
    error.issue = normalized
    ;(hydrationFailures ??= new WeakSet()).add(error)
    throw error
  }
}

function describeNode(node: Node): string {
  if (node.nodeType === 3) return '#text'
  if (node.nodeType === 8) return '#comment'
  if (node.nodeType === 11) return '#fragment'
  if (node.nodeType === 1) {
    return (node as Element).tagName.toLowerCase()
  }
  return `node:${node.nodeType}`
}
