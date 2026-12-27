import { isDev } from './environment'
import {
  claims,
  setHydrationClaims,
  HYDRATED_FRAGMENT_NODES,
  HYDRATED_TEMPLATE_NODE,
  SLOT_START,
  SLOT_END,
  type HydrationClaims,
  type HydrationIssue,
  type HydrationIssueCode,
  type HydrationIssueHandler,
  type HydrationOptions,
} from './hydration-claims'
import type { DOMElement, FictNode, FictVNode } from './types'

export {
  claims,
  HYDRATED_TEMPLATE_NODE,
  SLOT_START,
  SLOT_END,
  type HydrationIssue,
  type HydrationIssueCode,
  type HydrationIssueHandler,
  type HydrationOptions,
}

interface HydrationContext {
  cursor: Node | null
  boundary: Node | null
  owner: Document
  parent: ParentNode & Node
  pendingRepair?: HydrationRepairPlan | undefined
  onIssue?: HydrationIssueHandler | undefined
  strictHydration?: boolean | undefined
}

function createClaims(): HydrationClaims {
  return {
    active: isHydratingActive,
    hydrating: __fictIsHydrating,
    repair: finalizePendingHydrationRepair,
    abandonRepair: abandonPendingHydrationRepair,
    getRepairToken: getPendingHydrationRepairToken,
    suppressClaims: suppressHydrationClaimsForPendingRepair,
    withoutClaims: withoutHydrationClaims,
    isFailure: isHydrationFailure,
    withHydration,
    withHydrationRange,
    claimNodes,
    claimText,
    claimPropertyContents,
    claimComponent: claimComponentHost,
    appendChildren: appendHydratedChildren,
    claimSuspenseRange: () =>
      claimMarkerRange('fict:suspense-start', 'fict:suspense-end', 'Suspense', true),
    claimChildRange: parent =>
      claimMarkerRange(
        'fict:child-start',
        'fict:child',
        'reactive child',
        parent.nodeType === 11 || currentHydration?.parent === parent,
      ),
    claimVNodeRange: () => claimMarkerRange('fict:vnode-start', 'fict:vnode-end', 'VNode', true),
    claimConditionalRange: () =>
      claimMarkerRange('fict:cond:start', 'fict:cond:end', 'conditional', true),
    claimErrorBoundaryRange,
    stripFailedMarker,
    releaseRange,
    hydrateChildRange: (start, end, owner, fn) =>
      withHydrationRange(start, end, owner, () => hydrateFragment(owner, fn)),
    runInRange: (hydrate, start, end, owner, fn) =>
      hydrate ? withHydrationRange(start.nextSibling, end, owner, fn) : withoutHydrationClaims(fn),
    hydrateVNode,
    flattenHydrated,
    hydratedRangeFragment,
    hydrateFragment,
  }
}

function claimComponentHost(
  metaId: string | undefined,
  ownerDocument: Document,
  claimInner: () => DOMElement,
): { claimed: DOMElement } | { repairToken: object | null } {
  const eagerRange = claimMarkerRange(
    'fict:component-start',
    'fict:component-end',
    'component',
    false,
  )
  if (eagerRange) {
    withHydrationRange(eagerRange.start.nextSibling, eagerRange.end, ownerDocument, claimInner)
    return { claimed: hydratedRangeFragment(eagerRange.start, eagerRange.end) as DOMElement }
  }
  const host = claimFictHost(metaId)
  if (host) {
    if (!host.hasAttribute('data-fict-h')) withHydration(host, claimInner)
    return { claimed: host as DOMElement }
  }
  return { repairToken: getPendingHydrationRepairToken() }
}

function appendHydratedChildren(
  children: FictNode[],
  fragmentType: unknown,
  appendNode: (child: FictNode) => void,
): void {
  // HTML parsing merges adjacent text. Build the same text runs on the client
  // so arrays returned from components can claim their server nodes exactly.
  let text: string | undefined
  const flushText = () => {
    if (text === undefined) return
    appendNode(text)
    text = undefined
  }
  const append = (child: FictNode): void => {
    if (Array.isArray(child)) {
      for (const nested of child) append(nested)
    } else if (
      typeof child === 'string' ||
      typeof child === 'number' ||
      typeof child === 'bigint'
    ) {
      text = (text ?? '') + String(child)
    } else if ((child as FictVNode | null)?.type === fragmentType) {
      append((child as FictVNode).props?.children as FictNode)
    } else if (child != null && typeof child !== 'boolean') {
      flushText()
      appendNode(child)
    }
  }
  for (const child of children) append(child)
  flushText()
}

function stripFailedMarker(range: { start: Comment; end: Comment }): boolean {
  const failure = range.start.nextSibling as Comment | null
  if (failure?.nodeType === 8 && failure.data === 'fict:failed') {
    failure.remove()
    return true
  }
  return false
}

function releaseRange(start: Node, end: Node): void {
  let node = start.nextSibling
  while (node && node !== end) {
    const next = node.nextSibling
    node.parentNode?.removeChild(node)
    node = next
  }
}

function hydrateVNode(
  owner: Document,
  render: () => FictNode,
  toNodes: (value: FictNode) => Node[],
): { start: Comment; end: Comment } {
  const range = isHydratingActive()
    ? claimMarkerRange('fict:vnode-start', 'fict:vnode-end', 'VNode', true)
    : null
  const repair = range ? null : getPendingHydrationRepairToken()
  const restore = suppressHydrationClaimsForPendingRepair(repair)
  const start = range?.start ?? owner.createComment('fict:vnode-start')
  const end = range?.end ?? owner.createComment('fict:vnode-end')
  try {
    const content = range
      ? withHydrationRange(range.start.nextSibling, range.end, owner, render)
      : render()
    if (!range) {
      const fragment = owner.createDocumentFragment()
      fragment.append(start, ...toNodes(content), end)
      restore()
      finalizePendingHydrationRepair(repair, fragment)
    }
  } catch (error) {
    restore()
    abandonPendingHydrationRepair(repair)
    throw error
  } finally {
    restore()
  }
  return { start, end }
}

function flattenHydrated(values: FictNode[], node: FictNode): void {
  const isText = (value: FictNode) =>
    typeof value === 'string' || typeof value === 'number' || typeof value === 'bigint'
  const prev = values[values.length - 1]
  if (isHydratingActive() && isText(node) && isText(prev)) {
    values[values.length - 1] = String(prev) + String(node)
  } else {
    values.push(node)
  }
}

function ensureClaims(): HydrationClaims {
  if (!claims) setHydrationClaims(createClaims())
  return claims!
}

/** Enter descendants only after __fictEnterHydration or a direct hydration frame. */
export function hydrateChildren<T>(root: ParentNode & Node, fn: () => T): T {
  return ensureClaims().withHydration(root, fn)
}

/** Re-enter a range obtained during hydration, including a deferred boundary. */
export function hydrateRange<T>(
  start: Node | null,
  end: Node | null,
  owner: Document,
  fn: () => T,
): T {
  return ensureClaims().withHydrationRange(start, end, owner, fn)
}

let hydrationDepth = 0

export function __fictEnterHydration(): void {
  ensureClaims()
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
type HydratedFragment = DocumentFragment & { [HYDRATED_FRAGMENT_NODES]?: Node[] }
type HydratedTemplateNode = Node & { [HYDRATED_TEMPLATE_NODE]?: Node }

interface HydrationRepairPlan {
  parent: ParentNode & Node
  nodes: Node[]
  anchor: Node | null
  offset: number
}

function runHydration<T>(context: HydrationContext, fn: () => T): T {
  ensureClaims()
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
  return claimTemplate(ctx, templateRoot, fallback)
}

function failFallback(
  ctx: HydrationContext,
  start: Node | null,
  count: number,
  code: HydrationIssueCode,
  message: string,
  expected: string,
  actual: Node | null,
  fallback: () => Node,
): Node {
  const repair = captureHydrationRepairPlan(ctx, start, count)
  emitHydrationIssue(ctx, {
    code,
    message,
    expected,
    actual: actual ? describeNode(actual) : null,
    node: actual,
  })
  return mountFallback(ctx, fallback(), repair)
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
    if (matchesChildren(shape[2], range.start.nextSibling, range.end, false)) {
      return attachHydrationTemplate(fragment, templateRoot, shape)
    }
    return failFallback(
      ctx,
      range.start,
      fragment[HYDRATED_FRAGMENT_NODES]!.length,
      'node_type_mismatch',
      '[fict/hydration] Hydrated DOM nodes do not match the expected template fragment.',
      describeNode(templateRoot),
      range.start,
      fallback,
    )
  }
  if (ctx.pendingRepair) {
    const repair = ctx.pendingRepair
    const fallbackNode = fallback()
    ctx.pendingRepair = undefined
    return mountFallback(ctx, fallbackNode, repair)
  }
  if (!ctx.cursor) {
    return failFallback(
      ctx,
      null,
      0,
      'node_missing',
      '[fict/hydration] Missing DOM node while claiming hydrated template output.',
      describeNode(templateRoot),
      null,
      fallback,
    )
  }

  const count = isFragment ? templateRoot.childNodes.length : 1
  if (count === 0) return fallback()

  const claimed: Node[] = []
  let cursor: Node | null = ctx.cursor
  for (let i = 0; i < count; i++) {
    const expected = isFragment ? templateRoot.childNodes.item(i) : templateRoot
    if (!cursor || cursor === ctx.boundary) {
      return failFallback(
        ctx,
        claimed[0] ?? null,
        claimed.length,
        'node_missing',
        '[fict/hydration] Hydrated DOM ended before the expected template output.',
        describeNode(expected ?? templateRoot),
        null,
        fallback,
      )
    }
    const root = isFragment ? shape[2][i]! : shape
    if (expected && !matchesChildren([root], cursor, cursor.nextSibling, false)) {
      return failFallback(
        ctx,
        claimed[0] ?? cursor,
        count,
        'node_type_mismatch',
        '[fict/hydration] Hydrated DOM node does not match the expected template.',
        describeNode(expected),
        cursor,
        fallback,
      )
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
  return claimTextNode(ctx, value, fallback)
}

function claimTextNode(ctx: HydrationContext, value: string, fallback: () => Text): Text {
  if (ctx.pendingRepair) {
    const repair = ctx.pendingRepair
    const fallbackNode = fallback()
    ctx.pendingRepair = undefined
    return mountFallback(ctx, fallbackNode, repair) as Text
  }
  if (value === '' && (ctx.cursor?.nodeType !== 3 || (ctx.cursor as Text).data !== '')) {
    return mountFallback(ctx, fallback(), captureHydrationRepairPlan(ctx, ctx.cursor, 0)) as Text
  }
  if (!ctx.cursor || ctx.cursor === ctx.boundary) {
    return failFallback(
      ctx,
      null,
      0,
      'node_missing',
      '[fict/hydration] Missing text node while hydrating.',
      '#text',
      null,
      fallback,
    ) as Text
  }
  if (ctx.cursor.nodeType !== 3) {
    return failFallback(
      ctx,
      ctx.cursor,
      1,
      'node_type_mismatch',
      '[fict/hydration] Hydrated DOM node is not a text node.',
      '#text',
      ctx.cursor,
      fallback,
    ) as Text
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

function claimFictHost(expectedType: string | undefined): Element | null {
  const ctx = currentHydration
  if (!ctx || hydrationClaimSuppressionDepth > 0 || ctx.pendingRepair) return null
  const cursor = ctx.cursor
  if (!cursor || cursor === ctx.boundary || cursor.nodeType !== 1) return null
  const host = cursor as Element
  if (
    host.localName.toLowerCase() !== 'fict-host' ||
    !host.hasAttribute('data-fict-host') ||
    !host.getAttribute('data-fict-s')
  ) {
    return null
  }
  if (host.getAttribute('data-fict-h')) {
    if (!expectedType) return null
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
  }
  ctx.cursor = host.nextSibling
  return host
}

function claimErrorBoundaryRange(): { start: Comment; end: Comment } | null {
  const start = currentHydration?.cursor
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
  return claimMarkers(ctx, startPrefix, endPrefix, label, required)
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

function resolveRepairAnchor(repair: HydrationRepairPlan): Node | null {
  return repair.anchor?.parentNode === repair.parent
    ? repair.anchor
    : repair.parent.childNodes.item(Math.min(repair.offset, repair.parent.childNodes.length))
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
  ctx.cursor = resolveRepairAnchor(repair)
}

function removeExtraHydrationNodes(ctx: HydrationContext): void {
  if (ctx.pendingRepair) {
    const repair = ctx.pendingRepair
    ctx.pendingRepair = undefined
    removeRepairNodes(repair)
    ctx.cursor = resolveRepairAnchor(repair)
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

  const anchor = resolveRepairAnchor(repair)
  repair.parent.insertBefore(fallbackNode, anchor)
  ctx.cursor = anchor
  return fallbackFragmentNodes
    ? createHydratedFragment(ctx.owner, fallbackFragmentNodes)
    : fallbackNode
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
  const normalized: HydrationIssue = { code: issue.code, message: issue.message }
  if (issue.expected !== undefined) normalized.expected = issue.expected
  if (issue.actual != null) normalized.actual = issue.actual
  if (issue.node !== undefined) normalized.node = issue.node
  ctx.onIssue?.(normalized)
  if (isDev && typeof console !== 'undefined') console.warn?.(normalized.message)
  if (ctx.strictHydration) {
    const error = Object.assign(new Error(normalized.message), { issue: normalized })
    ;(hydrationFailures ??= new WeakSet()).add(error)
    throw error
  }
}

function describeNode(node: Node): string {
  const t = node.nodeType
  return t === 3
    ? '#text'
    : t === 8
      ? '#comment'
      : t === 11
        ? '#fragment'
        : t === 1
          ? (node as Element).tagName.toLowerCase()
          : `node:${t}`
}
