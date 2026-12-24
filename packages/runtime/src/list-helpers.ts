/**
 * List Helpers for Compiler-Generated Fine-Grained Updates
 *
 * These helpers are used by the compiler to generate efficient keyed list rendering.
 * They provide low-level primitives for DOM node manipulation without rebuilding.
 */

import { isDev } from './environment'
import { insert } from './compiled-children'
import { createElement, createElementInNamespace, createElementInParentNamespace } from './dom'
import { isNodeLike } from './dom-guards'
import { resolveParentRenderNamespace } from './dom-namespace'
import { createRenderTransaction } from './effect'
import { claims, hydrateRange } from './hydration'
import {
  createRootContext,
  destroyRoot,
  flushOnMount,
  currentRoot,
  popRoot,
  pushRoot,
  rejectValueRoot,
  replaceValueRoot,
  resolveParentOwnerDocument,
  type RootContext,
} from './lifecycle'
import {
  flattenFragments,
  insertNodeBefore,
  insertNodesBefore,
  removeNodes,
  toNodeArray,
  getFragmentChildNodes,
} from './node-ops'
import reconcileArrays from './reconcile'
import { scopeHost } from './resume-context'
import { reportRollbackFailure, tryRollback } from './rollback'
import { batch } from './scheduler'
import { syncSelectValue } from './select-value'
import {
  createSignal,
  flush,
  getSignalSubscriber,
  createScopeNode,
  finishRenderScope,
  setActiveSub,
  untrack,
  type Signal,
} from './signal'
import type { FictNode } from './types'

type ListNamespaceContext =
  | 'html'
  | 'svg'
  | 'mathml'
  | 'mathmlTextIntegration'
  | 'mathmlAnnotationXml'
  | 'parent'
  | null
  | undefined
type ListKey = string | number
type DuplicateListKey = symbol
type InternalListKey = ListKey | DuplicateListKey

// Re-export shared DOM helpers for compiler-generated code
export { insertNodesBefore, removeNodes, toNodeArray }

// ============================================================================
// Types
// ============================================================================

// Never look up occurrence metadata by a string that might be inherited.
const duplicateKey = /* @__PURE__ */ Symbol()

/** A keyed item with its DOM nodes and lifecycle root. */
interface RowBlock {
  /** Key supplied by the caller, including duplicate occurrences. */
  key: ListKey
  /** Only subsequent occurrences need an identity distinct from the public key. */
  [duplicateKey]?: DuplicateListKey
  /** Dense position in the order most recently built, independent of sparse source indices. */
  position: number
  /** Retain direct nodes without a one-element array. */
  nodes: Node | Node[]
  /** Root context for lifecycle management */
  root: RootContext
}

// A unique row already owns its lookup key. Later occurrences need a
// stable token without losing the exact key (including the sign of zero).
function rowIdentity(block: RowBlock): InternalListKey {
  return block[duplicateKey] ?? block.key
}

interface UpdatingRow<T> extends RowBlock {
  /** A user-retained reader may outlive the row and its DOM. */
  item: ItemCell<T> | undefined
  /** Only rows with reactive indices need an accessor after construction. */
  index: Signal<number> | undefined
  /** Last raw item value assigned to this block */
  rawItem: T
  /** Last raw index value assigned to this block */
  rawIndex: number
}

// Snapshots without a reactive index have no mutable inputs or
// rollback values. Do not retain subsequent same-key replacements.
type KeyedBlock<T = unknown> = RowBlock | UpdatingRow<T>

function hasInputs<T>(block: KeyedBlock<T>): block is UpdatingRow<T> {
  return Object.prototype.hasOwnProperty.call(block, 'rawItem')
}

/**
 * Container for managing keyed list blocks
 */
interface KeyedListContainer<T = unknown> {
  /** Start marker comment node */
  startMarker: Comment
  /** End marker comment node */
  endMarker: Comment
  /** May stay empty for an ordered numeric range until a lookup is needed. */
  blocks: Map<InternalListKey, KeyedBlock<T>>
  /** Current nodes in DOM order (including markers) */
  currentNodes: Node[]
  /** Next-frame node buffer to avoid reallocations */
  nextNodes: Node[]
  /** Ordered blocks in current DOM order */
  orderedBlocks: KeyedBlock<T>[]
  /** Next-frame ordered block buffer to avoid reallocations */
  nextOrderedBlocks: KeyedBlock<T>[]
  /** Allocated only while duplicate keys need identities beyond the first. */
  duplicateKeyIdentities: Map<ListKey, DuplicateListKey[]> | undefined
  /** Cleanup function */
  dispose: () => void
}

/**
 * Binding handle returned by createKeyedList for compiler-generated code
 */
export interface KeyedListBinding {
  /** Document fragment placeholder inserted by the compiler/runtime */
  marker: Comment | DocumentFragment
  /** Start marker comment node */
  startMarker: Comment
  /** End marker comment node */
  endMarker: Comment
  /** Flush pending items - call after markers are inserted into DOM */
  flush?: () => void
  /** Cleanup function */
  dispose: () => void
  /** Internal: number of duplicate-key identity entries currently retained */
  __duplicateKeyIdentitySize?: () => number
}

type FineGrainedRenderItem<T> = (
  itemSig: Signal<T>,
  indexSig: Signal<number>,
  key: ListKey,
) => FictNode

// Capture length once, as Array.prototype.map does. Finish reading the source
// before calling user keys or rendering. Only sparse inputs need an index map.
function collectListEntries<T>(items: T[], skipHoles: boolean) {
  const length = items.length
  // Grow with the live entries. Even a previously dense list can become
  // sparse, and its reported length need not match the number of values.
  const values: T[] = []
  let count = 0
  let indices: number[] | undefined
  for (let index = 0; index < length; index++) {
    if (skipHoles && !(index in items)) continue
    if (count !== index) {
      if (!indices) {
        indices = []
        for (let i = 0; i < count; i++) indices[i] = i
      }
      indices[count] = index
    }
    values[count++] = items[index]!
  }
  return { values, indices }
}

function updateBlockInputs<T>(block: UpdatingRow<T>, item: T, index: number): void {
  // Map treats both zeros as the same key. The retained row must still
  // observe a sign change, and a stable NaN needs no new item version.
  if (!Object.is(block.rawItem, item)) {
    block.rawItem = item
    if (block.item) setItem(block.item, item)
  }
  if (block.index && block.rawIndex !== index) {
    block.rawIndex = index
    block.index(index)
  }
}

// The first occurrence already lives under its public key.
// Allocate counts and identity objects only for keys that actually repeat.
function resolveDuplicateKey<T>(
  container: KeyedListContainer<T>,
  key: ListKey,
  keyOccurrences: Map<ListKey, number>,
): DuplicateListKey {
  const occurrence = keyOccurrences.get(key) ?? 1
  keyOccurrences.set(key, occurrence + 1)

  // The map and array index already identify the public key and occurrence.
  // Keep just an opaque token per extra occurrence until the row departs.
  const duplicates = (container.duplicateKeyIdentities ??= new Map())
  let identities = duplicates.get(key)
  if (!identities) {
    identities = []
    duplicates.set(key, identities)
  }
  while (identities.length < occurrence) identities.push(Symbol())

  return identities[occurrence - 1]!
}

/**
 * Drop identity slots for keys that left the list (and excess occurrence
 * slots for keys that shrank) after a completed diff. Without pruning the
 * map grows for the lifetime of the list as duplicated keys churn. Slots
 * still referenced by live blocks are exactly the ones kept: a key present
 * `c` times uses identities[0..c-2].
 */
function pruneDuplicateKeyIdentities<T>(
  container: KeyedListContainer<T>,
  keyOccurrences?: Map<ListKey, number>,
): void {
  const identitiesByKey = container.duplicateKeyIdentities
  if (!identitiesByKey) return
  if (!keyOccurrences) {
    container.duplicateKeyIdentities = undefined
    return
  }
  for (const [key, identities] of identitiesByKey) {
    const occurrences = keyOccurrences.get(key) ?? 0
    if (occurrences <= 1) {
      identitiesByKey.delete(key)
    } else if (identities.length > occurrences - 1) {
      identities.length = occurrences - 1
    }
  }
  if (!identitiesByKey.size) container.duplicateKeyIdentities = undefined
}

function warnDuplicateListKey(key: ListKey, phase: 'hydration' | 'rendering'): void {
  if (!isDev) return
  console.warn(
    `[fict] Duplicate key "${String(key)}" detected in list ${phase}. ` +
      `Each item should have a unique key. Duplicate items will be matched by occurrence.`,
  )
}

// ============================================================================
// DOM Manipulation Primitives
// ============================================================================

/**
 * Move nodes to a position before the anchor node.
 * This is optimized to avoid unnecessary DOM operations.
 *
 * @param parent - Parent node to move nodes within
 * @param nodes - Array of nodes to move
 * @param anchor - Node to insert before (or null for end)
 */
export function moveNodesBefore(parent: Node, nodes: Node[], anchor: Node | null): void {
  moveBlockNodes(parent, nodes, anchor, isNodeLike)
}

function moveBlockNodes(
  parent: Node,
  nodes: Node[],
  anchor: Node | null,
  validate?: typeof isNodeLike,
): void {
  // Insert in reverse order to maintain correct sequence
  // This way each node becomes the new anchor for the next
  for (let i = nodes.length - 1; i >= 0; i--) {
    const node = nodes[i]!
    if (validate && !validate(node, parent.ownerDocument ?? undefined)) {
      const message = isDev ? 'Invalid node in moveNodesBefore' : 'FICT:E_NODE'
      throw new Error(message)
    }
    // Only move if not already in correct position
    if (node.parentNode !== parent || node.nextSibling !== anchor) {
      const inserted = insertNodeBefore(parent, node, anchor)
      if (inserted !== node) {
        nodes[i] = inserted
        if (isDev)
          console.warn(
            '[fict] Node cloning fallback triggered during list reordering. The block now references the inserted clone.',
          )
      }
    }
    anchor = nodes[i]!
  }
  syncSelectValue(parent)
}

/**
 * Remove an array of nodes from the DOM
 *
 * @param nodes - Array of nodes to remove
 */
// Number.MAX_SAFE_INTEGER is 2^53 - 1, but we reset earlier to avoid any precision issues
const MAX_SAFE_VERSION = 0x1fffffffffffff // 2^53 - 1

// Readers can escape to handlers or start tracking long after the first
// render. Keep the value in its own cell. Neither a row root nor its DOM
// belongs to the reader, and the list itself need not retain the function.
interface ItemCell<T> {
  current: T
  version: number
  track: Signal<number> | undefined
}

function createItemCell<T>(current: T): ItemCell<T> {
  return { current, version: 0, track: undefined }
}

function setItem<T>(cell: ItemCell<T>, value: T): void {
  cell.current = value
  cell.version = cell.version >= MAX_SAFE_VERSION ? 1 : cell.version + 1
  cell.track?.(cell.version)
}

function accessItem<T>(this: ItemCell<T>, value?: T): T | void {
  if (arguments.length) return setItem(this, value as T)
  if (!this.track && getSignalSubscriber()) this.track = createSignal(this.version)
  this.track?.()
  return this.current
}

function itemReader<T>(cell: ItemCell<T>): Signal<T> {
  return (accessItem<T>).bind(cell) as Signal<T>
}

export function createVersionedSignalAccessor<T>(initialValue: T): Signal<T> {
  return itemReader(createItemCell(initialValue))
}

// ============================================================================
// Keyed List Container
// ============================================================================

interface DisposalFailure {
  error: unknown
}

// Only partial removals and rollbacks need per-block DOM work.
function removeKeyedBlocks<T>(
  blocks: KeyedBlock<T>[],
  container?: KeyedListContainer<T>,
  preserve?: ReadonlySet<Node>,
): DisposalFailure | undefined {
  let failure: DisposalFailure | undefined
  for (let i = 0; i < blocks.length; i++) {
    const block = blocks[i]!
    if (container) {
      if (container.nextOrderedBlocks[block.position] === block) continue
      container.blocks.delete(rowIdentity(block))
    }
    try {
      destroyRoot(block.root)
    } catch (error) {
      failure ??= { error }
    }
    try {
      const nodes = asNodeList(block.nodes)
      removeNodes(preserve ? nodes.filter(node => !preserve.has(node)) : nodes)
    } catch (error) {
      failure ??= { error }
    }
  }
  return failure
}

function indexRows<T>(
  blocks: Map<InternalListKey, KeyedBlock<T>>,
  order: KeyedBlock<T>[],
): Map<InternalListKey, KeyedBlock<T>> {
  for (let i = 0; i < order.length; i++) {
    const block = order[i]!
    blocks.set(rowIdentity(block), block)
  }
  return blocks
}

// A whole range shares one ordered pass for mounting or releasing its
// roots. The caller owns the DOM range. A callback may dispose the list,
// so keep reading the live length and finish siblings after a failure.
function visitRowRoots<T>(
  blocks: KeyedBlock<T>[],
  visit: (root: RootContext) => void,
): DisposalFailure | undefined {
  let failure: DisposalFailure | undefined
  for (let i = 0; i < blocks.length; i++) {
    const block = blocks[i]!
    try {
      visit(block.root)
    } catch (error) {
      failure ??= { error }
    }
  }
  return failure
}

function asNodeList(nodes: Node | Node[]): Node[] {
  return Array.isArray(nodes) ? nodes : [nodes]
}

function addBlockNodes(dest: Node[], nodes: Node | Node[]): void {
  if (Array.isArray(nodes)) {
    for (let i = 0; i < nodes.length; i++) dest.push(nodes[i]!)
  } else dest.push(nodes)
}

function writeBlockRange<T>(
  container: KeyedListContainer<T>,
  order: KeyedBlock<T>[],
  nodes: Node[],
): void {
  nodes.length = 0
  nodes.push(container.startMarker)
  for (let i = 0; i < order.length; i++) addBlockNodes(nodes, order[i]!.nodes)
  nodes.push(container.endMarker)
}

function lastNode({ nodes }: RowBlock): Node | undefined {
  return Array.isArray(nodes) ? nodes[nodes.length - 1] : nodes
}

/**
 * Read the nodes that the rows have now. A component with `if (request.loading) return <Spinner/>`
 * replaces its nodes later, for example. A marker ends each part that can change, so the last
 * node of a row stays. Other nodes between two rows belong to the second one. Code that moves
 * rows by itself, such as a drag and drop library, does not change which nodes a row has.
 */
function readRowNodes<T>(container: KeyedListContainer<T>): void {
  const { startMarker, orderedBlocks } = container
  let ends: Set<Node | undefined> | undefined
  let previous: Node | undefined = startMarker
  for (const block of orderedBlocks) {
    const { nodes } = block
    const last = lastNode(block)
    if (last && Array.isArray(nodes)) {
      let node: Node | null = last
      let index = nodes.length
      while (index && node === nodes[index - 1]) {
        node = node!.previousSibling
        index--
      }
      if (index || node !== previous) {
        ends ??= new Set([startMarker, ...orderedBlocks.map(lastNode)])
        const current = [last]
        for (node = last.previousSibling; node && !ends.has(node); node = node.previousSibling) {
          current.push(node)
        }
        if (node) block.nodes = current.reverse()
      }
    }
    previous = last
  }
  if (ends) writeBlockRange(container, orderedBlocks, container.currentNodes)
}

function rollbackKeyedBlocks<T>(createdBlocks: KeyedBlock<T>[], committed?: Node[]): void {
  const failure = removeKeyedBlocks(createdBlocks, undefined, committed && new Set(committed))
  if (failure)
    reportRollbackFailure('[fict] Failed to roll back a keyed list update.', failure.error)
}

/**
 * Create a container for managing a keyed list.
 * This sets up the marker nodes and provides cleanup.
 *
 * @returns Container object with markers, blocks map, and dispose function
 */
function createKeyedListContainer<T = unknown>(
  startOverride?: Comment,
  endOverride?: Comment,
  defaultOwnerDocument?: Document,
): KeyedListContainer<T> {
  const markerOwnerDocument =
    startOverride?.ownerDocument ?? endOverride?.ownerDocument ?? defaultOwnerDocument ?? document
  const startMarker = startOverride ?? markerOwnerDocument.createComment('fict:list:start')
  const endMarker = endOverride ?? markerOwnerDocument.createComment('fict:list:end')

  const dispose = () => {
    let failure = visitRowRoots(container.orderedBlocks, destroyRoot)
    const pendingFailure = visitRowRoots(container.nextOrderedBlocks, destroyRoot)
    failure ??= pendingFailure
    try {
      if (startMarker.parentNode && startMarker.parentNode === endMarker.parentNode) {
        const rangeOwnerDocument =
          startMarker.ownerDocument ?? endMarker.ownerDocument ?? markerOwnerDocument
        const range = rangeOwnerDocument.createRange()
        range.setStartBefore(startMarker)
        range.setEndAfter(endMarker)
        range.deleteContents()
      } else {
        removeNodes(container.currentNodes)
      }
    } catch (error) {
      failure ??= { error }
    } finally {
      container.blocks.clear()
      container.currentNodes = []
      container.nextNodes = []
      container.orderedBlocks.length = 0
      // An in-flight first render can still be collecting rows for rollback.
      // Release the handle's reference without truncating its local order.
      container.nextOrderedBlocks = []
      container.duplicateKeyIdentities = undefined
    }
    if (failure) throw failure.error
  }

  const container: KeyedListContainer<T> = {
    startMarker,
    endMarker,
    blocks: new Map<InternalListKey, KeyedBlock<T>>(),
    currentNodes: [startMarker, endMarker],
    nextNodes: [],
    orderedBlocks: [],
    nextOrderedBlocks: [],
    duplicateKeyIdentities: undefined,
    dispose,
  }

  return container
}

// ============================================================================
// Block Creation Helpers
// ============================================================================

// Create each snapshot outside the render scope. A retained reader must
// never keep the other accessor, rendered nodes or parent alive.
function staticReader<T>(value: T): Signal<T> {
  return function read(next?: T) {
    if (arguments.length) value = next as T
    return value
  } as Signal<T>
}

// ============================================================================
// Utilities
// ============================================================================

/**
 * Check if a node is between two markers
 */
export function isNodeBetweenMarkers(
  node: Node,
  startMarker: Comment,
  endMarker: Comment,
): boolean {
  let current: Node | null = startMarker.nextSibling
  while (current && current !== endMarker) {
    if (current === node) return true
    current = current.nextSibling
  }
  return false
}

function reorderBySwap<T>(
  parent: ParentNode & Node,
  first: KeyedBlock<T>,
  second: KeyedBlock<T>,
  validate?: typeof isNodeLike,
): boolean {
  if (first === second) return false
  // moveBlockNodes can adopt a clone, even before a later move throws.
  // Copy any fallback back to a direct block without retaining its array.
  const firstNodes = asNodeList(first.nodes)
  const secondNodes = asNodeList(second.nodes)
  if (firstNodes.length === 0 || secondNodes.length === 0) return false
  const lastFirst = firstNodes[firstNodes.length - 1]!
  const lastSecond = secondNodes[secondNodes.length - 1]!
  const afterFirst = lastFirst.nextSibling
  const afterSecond = lastSecond.nextSibling
  try {
    moveBlockNodes(parent, firstNodes, afterSecond, validate)
    moveBlockNodes(parent, secondNodes, afterFirst, validate)
  } finally {
    if (firstNodes !== first.nodes) first.nodes = firstNodes[0]!
    if (secondNodes !== second.nodes) second.nodes = secondNodes[0]!
  }
  return true
}

// ============================================================================
// High-Level List Binding (for compiler-generated code)
// ============================================================================

function rowNodes(
  rendered: FictNode,
  owner: Document,
  namespace?: ListNamespaceContext,
  namespaceParent?: Node | null,
): Node | Node[] {
  // Preserve nodes and arrays supplied by users, including foreign realms.
  if (isNodeLike(rendered, owner)) {
    return rendered.nodeType === 11 ? toNodeArray(rendered, owner) : rendered
  }
  if (Array.isArray(rendered) && rendered.every(n => isNodeLike(n, owner))) {
    return flattenFragments(rendered)
  }
  const element =
    namespace === 'parent' && namespaceParent
      ? createElementInParentNamespace(rendered, namespaceParent)
      : namespace && namespace !== 'parent'
        ? createElementInNamespace(rendered, namespace)
        : createElement(rendered)
  return toNodeArray(element, owner)
}

// Only arbitrary row results and receivers with their own map need
// the VNode renderer. Keep these imports out of a template-only bundle.
const listFallback = { validate: isNodeLike, nodes: rowNodes, insert, createElement }

/** @internal Only a single synchronous, untracked item read and no index.
 * The same renderer receives accessor arguments on older runtimes. */
export function __fictSnapshotList<T>(
  getItems: () => T[],
  keyFn: (item: T, index: number) => string | number,
  renderItem: (item: T, index: number, key: ListKey) => Node,
  _needsIndex: false,
  start: Comment,
  end: Comment,
  skipHoles: boolean,
  namespace: Exclude<ListNamespaceContext, 'parent' | null | undefined>,
): KeyedListBinding {
  return createFineGrainedKeyedList(
    { getItems, keyFn, renderItem, hostRoot: currentRoot },
    false,
    start,
    end,
    skipHoles,
    namespace,
    undefined,
    true,
  )
}

/** @internal A statically dispatched array with a fixed DOM template row. */
export function __fictTemplateList<T>(
  getItems: () => T[],
  keyFn: (item: T, index: number) => string | number,
  renderItem: (...args: Parameters<FineGrainedRenderItem<T>>) => Node,
  needsIndex: boolean,
  start: Comment,
  end: Comment,
  skipHoles: boolean,
  namespace: Exclude<ListNamespaceContext, 'parent' | null | undefined>,
  // The same call falls back to createKeyedList, whose ninth parameter is mapDispatch.
  _mapDispatch: false = false,
  snapshot?: boolean,
): KeyedListBinding {
  return createFineGrainedKeyedList(
    { getItems, keyFn, renderItem: withRowReaders(renderItem), hostRoot: currentRoot },
    needsIndex,
    start,
    end,
    skipHoles,
    namespace,
    undefined,
    snapshot,
  )
}

/**
 * Create a keyed list binding with automatic diffing and DOM updates.
 * This is used by compiler-generated code for efficient list rendering.
 *
 * @param getItems - Function that returns the current array of items
 * @param keyFn - Function to extract unique key from each item
 * @param renderItem - Function that creates DOM nodes for each item
 * @param mapDispatch - The compiler could not prove the receiver is an Array.
 * Keyed rows then apply only while it is a plain Array that inherits the built-in
 * `map`. Any other value runs its own `map` with the row renderer.
 * @returns Binding handle with markers and dispose function
 */
export function createKeyedList<T>(
  getItems: () => T[],
  keyFn: (item: T, index: number) => string | number,
  renderItem: FineGrainedRenderItem<T>,
  needsIndex?: boolean,
  startMarker?: Comment,
  endMarker?: Comment,
  skipHoles?: boolean,
  namespace?: ListNamespaceContext,
  mapDispatch?: boolean,
): KeyedListBinding {
  const resolvedNeedsIndex =
    arguments.length >= 4 ? !!needsIndex : renderItem.length > 1 /* has index param */
  return createFineGrainedKeyedList(
    {
      getItems,
      keyFn,
      renderItem: withRowReaders(renderItem),
      mappedItem: mapDispatch ? renderItem : undefined,
      hostRoot: currentRoot,
    },
    resolvedNeedsIndex,
    startMarker,
    endMarker,
    !!skipHoles,
    namespace,
    listFallback,
  )
}

// A store proxy binds inherited methods, so compare the prototype instead of
// the `map` value. The own-property check must not subscribe the list.
function inheritsArrayMap(value: unknown): value is unknown[] {
  return (
    Array.isArray(value) &&
    Object.getPrototypeOf(value) === Array.prototype &&
    !untrack(() => Object.prototype.hasOwnProperty.call(value, 'map'))
  )
}

// Adapt once per list. Only the accessor ABI needs to construct readers
// for a row. Keep escaped readers isolated from the other row arguments.
function withRowReaders<T>(render: FineGrainedRenderItem<T>): ListInputs<T>['renderItem'] {
  return (item, index, key, cell, indexSig) =>
    render(cell ? itemReader(cell) : staticReader(item), indexSig ?? staticReader(index), key)
}

interface ListInputs<T> {
  getItems: () => T[]
  keyFn: (item: T, index: number) => ListKey
  renderItem: (
    item: T,
    index: number,
    key: ListKey,
    cell?: ItemCell<T>,
    indexSig?: Signal<number>,
  ) => FictNode
  mappedItem?: FineGrainedRenderItem<T> | undefined
  hostRoot: RootContext | undefined
}

function createFineGrainedKeyedList<T>(
  inputs: ListInputs<T> | undefined,
  needsIndex: boolean,
  startOverride?: Comment,
  endOverride?: Comment,
  skipHoles = false,
  namespace?: ListNamespaceContext,
  fallback?: typeof listFallback,
  snapshot?: boolean,
): KeyedListBinding {
  // The compiler fixes this policy for the lifetime of a list. Keep both
  // the forward update and its rollback out of snapshot-only bundles.
  const updateInputs = snapshot && !needsIndex ? undefined : updateBlockInputs
  const owner = inputs?.hostRoot?.ownerDocument ?? document
  const container = createKeyedListContainer<T>(startOverride, endOverride, owner)
  const markerOwnerDocument = container.startMarker.ownerDocument ?? owner
  const useProvided = !!(startOverride && endOverride)
  const fragment = useProvided
    ? container.startMarker
    : markerOwnerDocument.createDocumentFragment()
  if (!useProvided) {
    ;(fragment as DocumentFragment).append(container.startMarker, container.endMarker)
  }
  let effectDispose: (() => void) | undefined
  let itemsRoot: RootContext | null = null
  let connectObserver: MutationObserver | null = null
  let effectStarted = false
  let startScheduled = false
  let initialHydrating = !!claims?.hydrating()

  // Close over the fixed list mode. Pass the renderer and owner explicitly
  // so releasing the input record also releases those references.
  function createKeyedBlock(
    key: ListKey,
    duplicate: DuplicateListKey | undefined,
    item: T,
    index: number,
    render: ListInputs<T>['renderItem'],
    hostRoot?: RootContext,
    namespaceParent?: Node | null,
  ): KeyedBlock<T> {
    // The compiler can prove that a row reads its item exactly once, in
    // an untracked initializer. Only live readers need a versioned cell.
    const cell = snapshot ? undefined : createItemCell(item)

    const indexSig = needsIndex ? createSignal(index) : undefined
    const root = createRootContext(hostRoot)
    if (namespaceParent) {
      root.ownerDocument = resolveParentOwnerDocument(
        namespaceParent,
        root.ownerDocument ?? namespaceParent.ownerDocument ?? document,
      )
    }
    if (namespace === 'parent') {
      root.renderNamespace = resolveParentRenderNamespace(namespaceParent, root.renderNamespace)
    } else if (namespace) {
      root.renderNamespace = namespace
    }
    const nodeOwnerDocument = root.ownerDocument ?? hostRoot?.ownerDocument ?? document
    const prevRoot = pushRoot(root)
    let nodes: Node | Node[] | undefined

    // First, isolate from parent effect to prevent child effects from being
    // purged when the outer effect (e.g., performDiff) re-runs
    const scope = createScopeNode()
    const prevSub = setActiveSub(scope)

    try {
      try {
        const rendered = render(item, index, key, cell, indexSig)
        if (fallback) {
          nodes = fallback.nodes(rendered, nodeOwnerDocument, namespace, namespaceParent)
        } else {
          // A template renderer is proven to return a DOM node.
          const node = rendered as Node
          nodes = node.nodeType === 11 ? getFragmentChildNodes(node) : node
        }
      } finally {
        finishRenderScope(scope, nodes !== undefined)
      }
    } catch (error) {
      tryRollback(destroyRoot, root, '[fict] Failed to roll back a keyed list block.')
      try {
        if (nodes) removeNodes(asNodeList(nodes))
      } catch (cleanupError) {
        reportRollbackFailure('[fict] Failed to remove a rejected keyed list block.', cleanupError)
      }
      throw error
    } finally {
      setActiveSub(prevSub)
      popRoot(prevRoot)
    }

    const block: KeyedBlock<T> =
      snapshot && !needsIndex
        ? { key, position: -1, nodes, root }
        : {
            key,
            position: -1,
            nodes,
            root,
            item: cell,
            index: indexSig,
            rawItem: item,
            rawIndex: index,
          }
    if (duplicate) block[duplicateKey] = duplicate
    return block
  }

  const collectBetween = (): Node[] => {
    const nodes: Node[] = []
    let cursor = container.startMarker.nextSibling
    while (cursor && cursor !== container.endMarker) {
      nodes.push(cursor)
      cursor = cursor.nextSibling
    }
    return nodes
  }

  // A shared parent supplies the namespace even when it is detached. Rendering
  // must finish before onMount, and detached render containers are supported.
  const getUsableParent = (): (ParentNode & Node) | null => {
    const endParent = container.endMarker.parentNode
    const startParent = container.startMarker.parentNode
    if (endParent && startParent && endParent === startParent) {
      return endParent as ParentNode & Node
    }
    return null
  }

  // Release every keyed row and its nodes while keeping both markers.
  const clearRows = (parent: ParentNode & Node): DisposalFailure | undefined => {
    if (!container.orderedBlocks.length && container.currentNodes.length === 2) return
    const failure = visitRowRoots(container.orderedBlocks, destroyRoot)
    if (!inputs) return failure
    // Disposed roots cannot be reused, even if a custom host rejects the DOM
    // operation. Drop ownership before calling back into the host.
    const { startMarker, endMarker } = container
    container.blocks.clear()
    container.orderedBlocks.length = 0
    container.nextOrderedBlocks.length = 0
    container.duplicateKeyIdentities = undefined
    container.currentNodes.length = 0
    container.currentNodes.push(startMarker, endMarker)
    container.nextNodes.length = 0
    try {
      if (parent.firstChild === startMarker && parent.lastChild === endMarker) {
        // An exclusively owned child range can use the platform's whole-
        // container removal path while preserving both marker identities.
        parent.replaceChildren(startMarker, endMarker)
      } else {
        const range = (parent.ownerDocument ?? markerOwnerDocument).createRange()
        range.setStartAfter(startMarker)
        range.setEndBefore(endMarker)
        range.deleteContents()
      }
    } catch (error) {
      if (inputs && getUsableParent() === parent) {
        try {
          removeNodes(collectBetween())
        } catch {
          // Retry against the actual surviving DOM, without any old row effects.
          if (inputs) container.currentNodes = [startMarker, ...collectBetween(), endMarker]
        }
      }
      return failure ?? { error }
    }
    return failure
  }

  // A dispatched receiver without the plain Array contract runs its own `map`.
  // `insert` then owns the marker range, as it would for an unspecialized call.
  let mapped: { receiver: unknown; version: Signal<number>; dispose: () => void } | undefined
  let mappedVersion = 0

  const releaseMapped = () => {
    const current = mapped
    mapped = undefined
    current?.dispose()
  }

  const renderMapped = (
    parent: ParentNode & Node,
    receiver: unknown,
    renderer: typeof listFallback,
    renderItem: FineGrainedRenderItem<T>,
  ) => {
    if (mapped) {
      mapped.receiver = receiver
      mapped.version(++mappedVersion)
      return
    }
    // Hydration resolved the end marker from the template path, which records the
    // first server node after the start marker as the insertion range start.
    initialHydrating = false
    if (!inputs) return
    const { hostRoot, keyFn } = inputs
    const state = {
      receiver,
      version: createSignal(mappedVersion),
      dispose: () => {},
    }
    const row = (item: T, index: number) =>
      renderItem((() => item) as Signal<T>, (() => index) as Signal<number>, keyFn(item, index))
    const prevSub = setActiveSub(undefined)
    const prevRoot = hostRoot ? pushRoot(hostRoot) : undefined
    try {
      state.dispose = renderer.insert(
        parent,
        () => {
          state.version()
          return (state.receiver as { map(fn: typeof row): FictNode }).map(row)
        },
        container.endMarker,
        renderer.createElement,
      )
    } finally {
      if (hostRoot) popRoot(prevRoot)
      setActiveSub(prevSub)
    }
    if (inputs) mapped = state
    else state.dispose()
  }

  // Failed host mutations are recoverable, but recovery need not share
  // the normal diff's execution frame.
  const recoverRows = (
    parent: ParentNode & Node,
    createdBlocks: KeyedBlock<T>[],
    blocks: KeyedListContainer<T>['blocks'],
    prevOrderedBlocks: KeyedBlock<T>[],
    nextOrderedBlocks: KeyedBlock<T>[],
    patching: boolean,
    updatedBlocks: { block: UpdatingRow<T>; item: T; index: number }[] | undefined,
  ) => {
    for (const block of createdBlocks) block.root.rollingBack = true
    rollbackKeyedBlocks(createdBlocks, container.currentNodes)
    if (inputs) {
      // Retained keys never left the index. Only staged rows and their
      // duplicate slots need to be removed before the next attempt.
      for (const block of createdBlocks) blocks.delete(rowIdentity(block))
      nextOrderedBlocks.length = 0
      if (patching) {
        // Removal callbacks may already have run. Only live rows can be
        // restored, and the DOM may have moved before insertion failed.
        container.orderedBlocks = prevOrderedBlocks.filter(
          block => blocks.get(rowIdentity(block)) === block,
        )
        container.nextNodes.length = 0
        writeBlockRange(container, container.orderedBlocks, container.currentNodes)
      }
      if (container.duplicateKeyIdentities) {
        const previousOccurrences = new Map<ListKey, number>()
        for (const block of container.orderedBlocks) {
          previousOccurrences.set(block.key, (previousOccurrences.get(block.key) ?? 0) + 1)
        }
        pruneDuplicateKeyIdentities(container, previousOccurrences)
      }
      if (updateInputs && updatedBlocks) {
        for (const previous of updatedBlocks) {
          const { block, item, index } = previous
          updateInputs(block, item, index)
        }
      }
      if (patching && getUsableParent() === parent) {
        try {
          reconcileArrays(
            parent,
            [container.startMarker, ...collectBetween(), container.endMarker],
            container.currentNodes,
          )
        } catch {
          // A host can reject recovery moves too. Retire the remaining
          // rows so a retry cannot reuse a half-committed ordering.
          clearRows(parent)
        }
      }
    }
  }

  // Reuse the two node buffers. A connected element can dispose the
  // list during insertion. Never publish local buffers after that point.
  const commitOrder = (parent: ParentNode & Node, order: KeyedBlock<T>[], move = true): boolean => {
    const prevNodes = container.currentNodes
    const nextNodes = container.nextNodes
    writeBlockRange(container, order, nextNodes)
    if (move) reconcileArrays(parent, prevNodes, nextNodes)
    if (!inputs) return false
    container.currentNodes = nextNodes
    container.nextNodes = prevNodes
    prevNodes.length = 0
    return true
  }

  // A fresh range has no old keys to probe or move. Stage new rows
  // with the same single-pass builder used for claiming server markup.
  // Both start with no duplicate identities, so only a later patch can
  // leave unused occurrences to prune.
  const populateRows = (
    parent: ParentNode & Node,
    values: T[],
    indices: number[] | undefined,
    hydrate: boolean,
  ) => {
    if (!inputs) return
    const { keyFn, renderItem, hostRoot } = inputs
    const { blocks, orderedBlocks: prevOrderedBlocks, nextOrderedBlocks } = container
    const newCount = values.length
    if (hydrate) {
      initialHydrating = false
      blocks.clear()
      container.duplicateKeyIdentities = undefined
    }
    nextOrderedBlocks.length = 0
    if (!newCount) {
      prevOrderedBlocks.length = 0
      container.currentNodes = [container.startMarker, container.endMarker]
      container.nextNodes.length = 0
      return
    }
    // Strictly increasing numbers prove uniqueness under Map's SameValueZero.
    // A tie (including signed zero), NaN or a different key type falls back
    // to the stored prefix without evaluating the key function twice.
    let indexByKey: typeof blocks | undefined
    let previous = -Infinity
    let occurrences: Map<ListKey, number> | undefined
    let patching = false
    const stage = () => {
      for (let entryIndex = 0; entryIndex < newCount; entryIndex++) {
        if (!inputs) break
        const item = values[entryIndex]!
        const index = indices?.[entryIndex] ?? entryIndex
        const key = keyFn(item, index)
        if (!inputs) break
        let duplicate: DuplicateListKey | undefined
        if (!indexByKey) {
          if (typeof key === 'number' && key > previous) previous = key
          else indexByKey = indexRows(blocks, nextOrderedBlocks)
        }
        if (indexByKey?.has(key)) {
          warnDuplicateListKey(key, hydrate ? 'hydration' : 'rendering')
          if (isDev && !inputs) break // A warning hook can dispose the list.
          duplicate = resolveDuplicateKey(container, key, (occurrences ??= new Map()))
        }
        const block = createKeyedBlock(key, duplicate, item, index, renderItem, hostRoot, parent)
        nextOrderedBlocks.push(block)
        if (!inputs) break
        block.position = entryIndex
        indexByKey?.set(rowIdentity(block), block)
      }
    }
    try {
      if (hydrate) {
        hydrateRange(
          container.startMarker.nextSibling,
          container.endMarker,
          parent.ownerDocument ?? markerOwnerDocument,
          stage,
        )
      } else {
        stage()
        if (inputs) {
          patching = true
          if (!commitOrder(parent, nextOrderedBlocks)) return
        }
      }
    } catch (error) {
      if (hydrate) {
        for (const block of nextOrderedBlocks) block.root.rollingBack = true
        rollbackKeyedBlocks(nextOrderedBlocks)
        blocks.clear()
        nextOrderedBlocks.length = 0
        container.duplicateKeyIdentities = undefined
        if (inputs) {
          container.currentNodes = [container.startMarker, ...collectBetween(), container.endMarker]
        }
      } else {
        recoverRows(
          parent,
          nextOrderedBlocks,
          blocks,
          prevOrderedBlocks,
          nextOrderedBlocks,
          patching,
          undefined,
        )
      }
      throw error
    }
    if (!inputs) {
      rollbackKeyedBlocks(nextOrderedBlocks)
      return
    }
    container.orderedBlocks = nextOrderedBlocks
    container.nextOrderedBlocks = prevOrderedBlocks
    prevOrderedBlocks.length = 0
    if (hydrate) {
      container.currentNodes = [container.startMarker, ...collectBetween(), container.endMarker]
      container.nextNodes.length = 0
    }
    const failure = visitRowRoots(nextOrderedBlocks, flushOnMount)
    if (failure) throw failure.error
  }

  const patchRows = (parent: ParentNode & Node, values: T[], indices: number[] | undefined) => {
    if (!inputs) return
    const { keyFn, renderItem, hostRoot } = inputs
    const { blocks, orderedBlocks: prevOrderedBlocks, nextOrderedBlocks } = container
    const newCount = values.length
    const prevCount = prevOrderedBlocks.length
    let matched = 0
    let changedKey!: ListKey
    // Equal public keys in the same positions also have the same occurrence
    // numbers. Probe without allocating a counts map or mutating row inputs.
    if (newCount === prevCount) {
      for (; matched < prevCount; matched++) {
        const item = values[matched]!
        const index = indices?.[matched] ?? matched
        changedKey = keyFn(item, index)
        if (!inputs) return
        if (!Object.is(prevOrderedBlocks[matched]!.key, changedKey)) break
      }
      if (matched === prevCount) {
        if (!isDev && !updateInputs) return
        for (let i = 0; i < prevCount; i++) {
          const item = values[i]!
          const index = indices?.[i] ?? i
          const block = prevOrderedBlocks[i]!
          if (isDev && block[duplicateKey]) {
            warnDuplicateListKey(block.key, 'rendering')
            if (!inputs) return
          }
          if (updateInputs && hasInputs(block)) updateInputs(block, item, index)
        }
        return
      }
    }

    // An empty index means the committed keys are strictly increasing
    // numbers. Merge in one pass while the next keys stay ordered too.
    let indexByKey = blocks.size ? blocks : undefined
    let cursor = 0
    let previous = -Infinity
    nextOrderedBlocks.length = 0
    const createdBlocks: KeyedBlock<T>[] = []
    let mismatchCount = 0
    let mismatchFirst = -1
    let mismatchSecond = -1
    let keyOccurrences: Map<ListKey, number> | undefined
    let updatedBlocks: { block: UpdatingRow<T>; item: T; index: number }[] | undefined
    let removalFailure: DisposalFailure | undefined
    let recoveryOrder: KeyedBlock<T>[] | undefined

    try {
      for (let i = 0; i < newCount; i++) {
        if (!inputs) break
        const item = values[i]!
        const index = indices?.[i] ?? i
        // Reuse the entire probe, including the first mismatching key. A
        // getter used as a key must be evaluated only once per input row.
        const key =
          i < matched
            ? prevOrderedBlocks[i]!.key
            : i === matched && newCount === prevCount
              ? changedKey
              : keyFn(item, index)
        if (!inputs) break
        let duplicate: DuplicateListKey | undefined
        let block: KeyedBlock<T> | undefined
        if (!indexByKey && typeof key === 'number' && key > previous) {
          previous = key
          while (cursor < prevCount) {
            const candidate = prevOrderedBlocks[cursor]!
            if ((candidate.key as number) > key) break
            cursor++
            if (candidate.key === key) {
              block = candidate
              break
            }
          }
        } else {
          if (!indexByKey) {
            // A skipped key may occur later, and a new key from this
            // pass can already have a duplicate. Index both sets once.
            indexByKey = indexRows(blocks, prevOrderedBlocks)
            indexRows(blocks, createdBlocks)
          }
          block = indexByKey.get(key)
          // A position from an earlier attempt is valid only if this
          // exact block has already been placed there in the new order.
          if (block && nextOrderedBlocks[block.position] === block) {
            warnDuplicateListKey(key, 'rendering')
            if (isDev && !inputs) break // A warning hook can dispose the list.
            duplicate = resolveDuplicateKey(container, key, (keyOccurrences ??= new Map()))
            block = indexByKey.get(duplicate)
          }
        }

        if (block) {
          if (
            updateInputs &&
            hasInputs(block) &&
            (!Object.is(block.rawItem, item) || (block.index && block.rawIndex !== index))
          ) {
            ;(updatedBlocks ??= []).push({ block, item: block.rawItem, index: block.rawIndex })
            updateInputs(block, item, index)
          }
        } else {
          // Create new block
          block = createKeyedBlock(key, duplicate, item, index, renderItem, hostRoot, parent)
          createdBlocks.push(block)
          if (!inputs) break
          indexByKey?.set(rowIdentity(block), block)
        }

        block.position = i
        nextOrderedBlocks.push(block)
        if (mismatchCount < 3 && prevOrderedBlocks[i] !== block) {
          if (mismatchCount === 0) mismatchFirst = i
          else if (mismatchCount === 1) mismatchSecond = i
          mismatchCount++
        }
      }
      if (!inputs) {
        rollbackKeyedBlocks(createdBlocks)
        return
      }

      recoveryOrder = prevOrderedBlocks
      const canAppend = prevCount > 0 && newCount > prevCount && mismatchFirst === prevCount
      if (canAppend) {
        const appendedNodes = container.nextNodes
        for (const block of createdBlocks) {
          addBlockNodes(appendedNodes, block.nodes)
        }
        if (appendedNodes.length > 0) {
          let inserted: Node[]
          try {
            inserted = insertNodesBefore(parent, appendedNodes, container.endMarker)
          } finally {
            appendedNodes.length = 0
          }
          if (!inputs) return
          const currentNodes = container.currentNodes
          currentNodes.pop()
          let offset = 0
          for (const block of createdBlocks) {
            const nodes = block.nodes
            if (!Array.isArray(nodes)) {
              block.nodes = inserted[offset++]!
              currentNodes.push(block.nodes)
              continue
            }
            const end = offset + nodes.length
            // Adoption preserves identity. Only a clone fallback needs to
            // replace the block's array, which may belong to the caller.
            for (let i = offset; i < end; i++) {
              if (nodes[i - offset] !== inserted[i] && block.nodes === nodes) {
                block.nodes = inserted.slice(offset, end)
              }
              currentNodes.push(inserted[i]!)
            }
            offset = end
          }
          currentNodes.push(container.endMarker)
        }
      } else {
        readRowNodes(container)
        // Phase 2: Remove old blocks that are no longer in the list
        if (prevCount + createdBlocks.length > newCount) {
          // A renderer can transfer existing DOM to a new key. Reconciliation
          // still considers these nodes attached, including a focused input.
          let transferred: Set<Node> | undefined
          for (const block of createdBlocks) {
            for (const node of asNodeList(block.nodes)) {
              if (node.parentNode === parent) (transferred ??= new Set()).add(node)
            }
          }
          removalFailure = removeKeyedBlocks(prevOrderedBlocks, container, transferred)
          recoveryOrder = nextOrderedBlocks
          if (!inputs) {
            if (removalFailure) throw removalFailure.error
            return
          }
        }

        const canReorderInPlace =
          createdBlocks.length === 0 && nextOrderedBlocks.length === prevOrderedBlocks.length

        let skipReconcile = false
        let updateNodeBuffer = true

        if (canReorderInPlace && nextOrderedBlocks.length > 0 && !keyOccurrences) {
          if (mismatchCount === 0) {
            skipReconcile = true
            updateNodeBuffer = false
          } else if (
            mismatchCount === 2 &&
            prevOrderedBlocks[mismatchFirst] === nextOrderedBlocks[mismatchSecond] &&
            prevOrderedBlocks[mismatchSecond] === nextOrderedBlocks[mismatchFirst]
          ) {
            if (
              reorderBySwap(
                parent,
                prevOrderedBlocks[mismatchFirst]!,
                prevOrderedBlocks[mismatchSecond]!,
                fallback?.validate,
              )
            ) {
              skipReconcile = true
            }
          }
        }

        if (updateNodeBuffer && !commitOrder(parent, nextOrderedBlocks, !skipReconcile)) return
      }
    } catch (error) {
      // Recovery probes the index after dropping staged rows. Once
      // removal has run, never reintroduce the roots it already destroyed.
      // A failed cleanup can dispose the whole list. Its local staging
      // buffer still contains rows, but the handle has released its index.
      if (inputs && !indexByKey && recoveryOrder) indexRows(blocks, recoveryOrder)
      recoverRows(
        parent,
        createdBlocks,
        blocks,
        prevOrderedBlocks,
        nextOrderedBlocks,
        recoveryOrder !== undefined,
        updatedBlocks,
      )
      throw error
    }
    // Mount failures are reported after committing every live row.
    container.orderedBlocks = nextOrderedBlocks
    container.nextOrderedBlocks = prevOrderedBlocks
    prevOrderedBlocks.length = 0
    pruneDuplicateKeyIdentities(container, keyOccurrences)
    const mountFailure = visitRowRoots(createdBlocks, flushOnMount)
    if (removalFailure) throw removalFailure.error
    if (mountFailure) throw mountFailure.error
  }

  const performDiff = () => {
    if (!inputs) return
    // During SSR, render synchronously without waiting for DOM connection
    const isSSR = scopeHost?.isSSR()
    const parent = isSSR
      ? (container.startMarker.parentNode as (ParentNode & Node) | null)
      : getUsableParent()
    if (!parent) return
    const { getItems, mappedItem } = inputs
    batch(() => {
      const prevOrderedBlocks = container.orderedBlocks
      // Read the current branch before mutating any row or reconciliation buffer.
      const root = createRootContext(currentRoot)
      const hostRoot = pushRoot(root)
      let newItems: T[]
      try {
        newItems = getItems()
      } catch (error) {
        itemsRoot = rejectValueRoot(itemsRoot, root, error, !inputs)
        throw error
      } finally {
        popRoot(hostRoot)
      }
      if (!inputs) {
        destroyRoot(root)
        return
      }
      itemsRoot = replaceValueRoot(itemsRoot, root)
      // Only lists with dynamic map dispatch can own a mapped range.
      // Keep its teardown out of the statically dispatched array path.
      if (mappedItem && fallback) {
        if (!inheritsArrayMap(newItems)) {
          if (!mapped) {
            const failure = clearRows(parent)
            if (failure) throw failure.error
            if (!inputs) return
          }
          renderMapped(parent, newItems, fallback, mappedItem)
          return
        }
        releaseMapped()
        if (!inputs) return
      }
      const { values, indices } = collectListEntries(newItems, skipHoles)
      if (!inputs) return
      const newCount = values.length

      const hydrate = !!claims?.active() && initialHydrating
      if (
        hydrate ||
        (newCount > 0 && prevOrderedBlocks.length === 0 && container.blocks.size === 0)
      ) {
        populateRows(parent, values, indices, hydrate)
        return
      }
      if (newCount === 0) {
        const failure = clearRows(parent)
        if (failure) throw failure.error
        return
      }

      patchRows(parent, values, indices)
    })
  }

  const disconnectObserver = () => {
    const observer = connectObserver
    connectObserver = null
    observer?.disconnect()
  }

  const ensureEffectStarted = (): boolean => {
    if (!inputs || effectStarted) return effectStarted
    const { hostRoot } = inputs
    // During SSR, render synchronously without waiting for DOM connection
    const isSSR = scopeHost?.isSSR()
    const parent = isSSR
      ? (container.startMarker.parentNode as (ParentNode & Node) | null)
      : getUsableParent()
    if (!parent) return false
    const prev = hostRoot ? pushRoot(hostRoot) : undefined
    // Callbacks can flush or dispose the list before the initial transaction
    // returns its handle. Claim startup first, and allow retries on failure.
    effectStarted = true
    try {
      // An explicit flush can connect the markers in a detached tree.
      // The observed document may never deliver another mutation.
      if (connectObserver) {
        disconnectObserver()
        if (!inputs) return false
      }
      const stop = createRenderTransaction(performDiff)
      if (inputs) effectDispose = stop
      else stop()
    } catch (error) {
      effectStarted = false
      throw error
    } finally {
      if (hostRoot) popRoot(prev)
    }
    return true
  }

  const waitForConnection = () => {
    if (!inputs || connectObserver || typeof MutationObserver === 'undefined') return
    const root = container.startMarker.getRootNode?.() ?? markerOwnerDocument
    const observer = new MutationObserver(() => {
      if (connectObserver === observer && ensureEffectStarted()) flush()
    })
    connectObserver = observer
    const options = { childList: true, subtree: true }
    try {
      observer.observe(markerOwnerDocument, options)
      // A ShadowRoot is already a DocumentFragment, including across realms.
      if (root?.nodeType === 11 && connectObserver === observer) observer.observe(root, options)
    } catch (error) {
      if (connectObserver === observer) tryRollback(disconnectObserver, undefined)
      throw error
    }
  }

  const scheduleStart = () => {
    if (startScheduled || !inputs || effectStarted) return
    startScheduled = true
    const run = () => {
      startScheduled = false
      if (!ensureEffectStarted()) {
        waitForConnection()
      }
    }
    if (typeof queueMicrotask === 'function') {
      queueMicrotask(run)
    } else {
      Promise.resolve()
        .then(run)
        .catch(() => undefined)
    }
  }

  scheduleStart()

  return {
    get marker() {
      scheduleStart()
      return fragment
    },
    startMarker: container.startMarker,
    endMarker: container.endMarker,
    // Flush pending items - call after markers are inserted into DOM
    flush: () => {
      if (!inputs) return
      scheduleStart()
      if (ensureEffectStarted()) {
        flush()
      } else {
        waitForConnection()
      }
    },
    dispose: () => {
      if (!inputs) return
      // The handle can outlive its markers. Release all application inputs
      // before running any teardown, including callbacks that throw or reenter.
      inputs = undefined
      let failure: DisposalFailure | undefined
      try {
        effectDispose?.()
      } catch (error) {
        failure = { error }
      }
      try {
        itemsRoot = replaceValueRoot(itemsRoot, null)
      } catch (error) {
        failure ??= { error }
      }
      if (fallback && mapped) {
        try {
          releaseMapped()
        } catch (error) {
          failure ??= { error }
        }
      }
      try {
        disconnectObserver()
      } catch (error) {
        failure ??= { error }
      }
      try {
        container.dispose()
      } catch (error) {
        failure ??= { error }
      }
      if (failure) throw failure.error
    },
    __duplicateKeyIdentitySize: () => container.duplicateKeyIdentities?.size ?? 0,
  }
}
