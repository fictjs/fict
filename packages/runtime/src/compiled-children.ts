// Only compiler-generated insert and conditional helpers need these branches.
// Keep them separate from public render and advanced binding entry points.
import {
  type CreateElementFn,
  resolveReactiveNode,
  releaseChildNodes,
  handleChildError,
  isRootDisposed,
  isPrimitiveChild,
  isReactive,
  rollbackRootAfterFailure,
  configureRootForDOMParent,
  materializeChild,
  nodesBetween,
  type ConditionalBindingOptions,
  type BindingHandle,
} from './binding'
import { isNodeLike } from './dom-guards'
import { createRenderTransaction, handleEffectFailure } from './effect'
import { isDev } from './environment'
import {
  HYDRATED_TEMPLATE_NODE,
  claimConditionalRange,
  hydratedRangeFragment,
  hydrateFragment,
  claims,
  claimText,
  getPendingHydrationRepairToken,
  suppressHydrationClaimsForPendingRepair,
  finalizePendingHydrationRepair,
  __fictIsHydrating,
  hydrateRange,
  isHydratingActive,
} from './hydration'
import {
  createRootContext,
  deferRootRefAssignments,
  destroyRoot,
  flushDeferredRefAssignments,
  flushOnMount,
  getCurrentRoot,
  pushRoot,
  popRoot,
  registerRootCleanup,
  withRootContext,
  type RootContext,
} from './lifecycle'
import {
  toNodeArray,
  getFragmentChildNodes,
  removeNodes,
  insertNodeBefore,
  insertNodesBefore,
} from './node-ops'
import { takeHydratedInsertStart } from './template-path'
import { createScopeHost, __fictIsSSR, __fictIsResumable } from './resume-context'
import { tryRollback } from './rollback'
import { syncSelectValue } from './select-value'
import { computed, untrack, activeCleanupFlushId } from './signal'
import type { Cleanup, FictNode, FictVNode } from './types'
import { createVNodeReconciler } from './vnode-reconcile'

function containsKeyedVNode(node: FictNode): boolean {
  return Array.isArray(node)
    ? node.some(containsKeyedVNode)
    : node != null && typeof node === 'object' && 'type' in node && node.key !== undefined
}

// General insertions accept user values, arrays and a marker overload.
// Compiler-owned slots have a fixed marker and a single-node factory.
const generalInsert = { isNodeLike, materializeChild, toNodeArray, createVNodeReconciler }

/**
 * Insert reactive content into a parent element.
 * This is a simpler API than createChildBinding for basic cases.
 *
 * @param parent - The parent element to insert into
 * @param getValue - Function that returns the value to render
 * @param markerOrCreateElement - Optional marker node to insert before, or createElementFn
 * @param createElementFn - Optional function to create DOM elements (when marker is provided)
 */
export function insert(
  parent: ParentNode & Node,
  getValue: () => FictNode,
  markerOrCreateElement?: Node | CreateElementFn,
  createElementFn?: CreateElementFn,
): Cleanup {
  return insertDynamic(parent, getValue, markerOrCreateElement, createElementFn, generalInsert)
}

/** @internal A local template invocation with inert arguments, or a
 * projection of one of its literal strings. Neither expression can subscribe.
 * Server boundaries and hydration ranges still use the normal insertion code.
 */
export function __fictInsertTemplate<T extends FictNode>(
  parent: ParentNode & Node,
  read: () => T,
  marker: Node,
  create?: (value: T) => Node,
): Cleanup {
  const host = getCurrentRoot()
  if (
    !host ||
    isDev ||
    (createScopeHost && (__fictIsSSR() || __fictIsResumable())) ||
    (claims && (__fictIsHydrating() || isHydratingActive())) ||
    !marker ||
    marker.parentNode !== parent ||
    isRootDisposed(host) ||
    activeCleanupFlushId !== 0
  ) {
    return insertDynamic(parent, read, marker, create as CreateElementFn | undefined)
  }
  const owner = marker.ownerDocument ?? parent.ownerDocument ?? document
  return create
    ? insertTemplateComponent(parent, read, marker, owner, host, create)
    : insertLiteralText(parent, read as () => string, marker, owner, host)
}

// A literal never owns a child root or a range. Retain only the actual
// Text node so a cross-document clone is also removed during rollback.
function insertLiteralText(
  parent: ParentNode & Node,
  read: () => string,
  marker: Node,
  owner: Document,
  host: RootContext,
): Cleanup {
  let node: Node | undefined
  const release = () => {
    if (!node) return
    const previous = node
    node = undefined
    removeNodes([previous])
  }
  try {
    node = owner.createTextNode(read())
    node = insertNodeBefore(parent, node, marker)
    syncSelectValue(parent)
  } catch (error) {
    tryRollback(release, undefined)
    handleEffectFailure(error, host)
  }
  registerRootCleanup(release)
  return release
}

function insertTemplateComponent<T extends FictNode>(
  parent: ParentNode & Node,
  read: () => T,
  marker: Node,
  owner: Document,
  host: RootContext,
  create: (value: T) => Node,
): Cleanup {
  let child: RootContext | null = null
  let nodes: Node | Node[] | undefined
  const release = () => {
    const root = child
    const previous = nodes
    child = null
    nodes = undefined
    releaseChildNodes(root, Array.isArray(previous) ? previous : previous ? [previous] : [])
  }
  try {
    const root = createRootContext(host)
    child = root
    configureRootForDOMParent(root, parent, owner)
    const previous = pushRoot(root)
    let committed = false
    try {
      const value = read()
      try {
        const node = untrack(() => create(value))
        nodes = node.nodeType === 11 ? getFragmentChildNodes(node) : node
        if (
          !isRootDisposed(host) &&
          !isRootDisposed(root) &&
          (!root.suspended || root.graphSuspended)
        ) {
          if (Array.isArray(nodes)) {
            nodes = insertNodesBefore(parent, nodes, marker)
          } else {
            // Record a replacement before select synchronization can throw.
            nodes = insertNodeBefore(parent, nodes, marker)
            syncSelectValue(parent)
          }
          committed = !isRootDisposed(host) && !isRootDisposed(root)
        }
      } catch (error) {
        handleChildError(error, root)
      }
      if (!committed) release()
    } finally {
      popRoot(previous)
    }
    if (committed) flushOnMount(root)
  } catch (error) {
    if (child) child.rollingBack = true
    tryRollback(release, undefined)
    handleEffectFailure(error, host)
  }
  registerRootCleanup(release)
  return release
}

function insertDynamic(
  parent: ParentNode & Node,
  getValue: () => FictNode,
  markerOrCreateElement?: Node | CreateElementFn,
  createElementFn?: CreateElementFn,
  general?: typeof generalInsert,
): Cleanup {
  // Supplying the collection operations only at the general entry keeps
  // array reconciliation out of modules that only insert templates.
  const hostRoot = getCurrentRoot()
  const parentOwnerDocument = parent.ownerDocument ?? document
  let marker: Node
  let ownsMarker = false
  let createFn: CreateElementFn | undefined = createElementFn

  if (
    general ? general.isNodeLike(markerOrCreateElement, parentOwnerDocument) : markerOrCreateElement
  ) {
    marker = markerOrCreateElement as Node
    createFn = createElementFn
  } else {
    marker = parentOwnerDocument.createComment('fict:insert')
    parent.appendChild(marker)
    createFn = markerOrCreateElement as CreateElementFn | undefined
    ownsMarker = true
  }
  const markerOwnerDocument = marker.ownerDocument ?? parentOwnerDocument

  let currentNodes: Node[] = []
  let currentText: Text | null = null
  let currentRoot: RootContext | null = null
  let keyed: ReturnType<typeof createVNodeReconciler> | undefined
  let initialHydrating = !!claims && __fictIsHydrating()
  let disposed = false

  // Only a server marker can have its dynamic text merged into a static
  // prefix. Avoid touching sibling getters on an ordinary client insert.
  if (claims && initialHydrating && !ownsMarker) {
    const expectedMarker = (marker as Node & { [HYDRATED_TEMPLATE_NODE]?: Node })[
      HYDRATED_TEMPLATE_NODE
    ]
    const expectedPreviousSibling = expectedMarker?.previousSibling
    const hydratedPreviousSibling = marker.previousSibling
    if (expectedMarker?.nodeType === 8 && hydratedPreviousSibling?.nodeType === 3) {
      const expectedStaticPrefix =
        expectedPreviousSibling?.nodeType === 3 ? (expectedPreviousSibling as Text).data : ''
      const hydratedText = hydratedPreviousSibling as Text
      if (hydratedText.data.startsWith(expectedStaticPrefix)) {
        if (expectedStaticPrefix.length === 0) {
          currentText = hydratedText
          currentNodes = [currentText]
        } else {
          const dynamicText = hydratedText.data.slice(expectedStaticPrefix.length)
          // A nullish, boolean or empty value rendered no text on the server. Only
          // split off a node when the server merged dynamic text into the prefix.
          if (dynamicText.length > 0) {
            hydratedText.data = expectedStaticPrefix
            currentText = markerOwnerDocument.createTextNode(dynamicText)
            marker.parentNode?.insertBefore(currentText, marker)
            currentNodes = [currentText]
          }
        }
      }
    }
  }

  const readValue = (): FictNode => {
    const value = getValue()
    return general && Array.isArray(value) ? resolveReactiveNode(value) : value
  }

  const clearCurrentNodes = (keepKeys = false) => {
    const root = currentRoot
    const nodes = currentNodes
    currentRoot = null
    currentNodes = []
    try {
      if (!keepKeys && keyed) {
        const previous = keyed
        keyed = undefined
        previous.dispose()
      }
    } finally {
      releaseChildNodes(root, nodes)
    }
  }

  // An arbitrary JavaScript collection can produce keyed VNodes even when the
  // compiler cannot specialize its mapping operation. Keep their instances
  // under the insertion owner across successive evaluation roots.
  const reconcileKeys = (value: FictNode, root: RootContext, hydrating: boolean): boolean => {
    if (!general || !createFn || !Array.isArray(value) || !containsKeyedVNode(value)) return false
    keyed ??= general.createVNodeReconciler(createFn, hostRoot, markerOwnerDocument)
    const reconciler = keyed
    const plan = untrack(() => reconciler.prepare(value))
    try {
      clearCurrentNodes(true)
      if (disposed || isRootDisposed(root)) {
        destroyRoot(root)
        return true
      }
      currentRoot = root
      currentText = null
      untrack(() => reconciler.commit(plan, marker, hydrating))
      return true
    } finally {
      reconciler.discard(plan)
    }
  }

  const setTextNode = (textValue: string, shouldInsert: boolean, parentNode: ParentNode & Node) => {
    if (!currentText) {
      currentText = (parentNode.ownerDocument ?? markerOwnerDocument).createTextNode(textValue)
    } else if (currentText.data !== textValue) {
      currentText.data = textValue
      syncSelectValue(currentText)
    }

    if (!shouldInsert) {
      clearCurrentNodes()
      return
    }

    if (currentNodes.length === 1 && currentNodes[0] === currentText) {
      return
    }

    clearCurrentNodes()
    const insertedNodes = insertNodesBefore(parentNode, [currentText], marker)
    currentText = (insertedNodes[0] as Text | undefined) ?? currentText
    currentNodes = insertedNodes
  }

  // A client insertion never enters initial hydration on a later update.
  // Guard the closure itself so a client-only bundle can drop the range
  // and fragment operations it captures.
  const hydrateInitialContent =
    claims && initialHydrating
      ? (start: Node, root: RootContext): void => {
          const prev = pushRoot(root)
          let primitive = false
          let reconciled = false
          let committed = false
          try {
            const fragment = hydrateRange(start, marker, markerOwnerDocument, () =>
              hydrateFragment(markerOwnerDocument, () => {
                // A helper or children getter can itself create template nodes, so
                // evaluation must run inside the same range as materialization.
                const value = readValue()
                primitive = isPrimitiveChild(value)
                if (primitive) {
                  if (value != null && typeof value !== 'boolean') {
                    const text = String(value)
                    claimText(text, () => markerOwnerDocument.createTextNode(text))
                  }
                } else if (reconcileKeys(value, root, true)) {
                  reconciled = true
                } else if (createFn) {
                  // The DOM array path preserves live hydration nodes and gives
                  // reactive functions their own child binding without reparenting.
                  untrack(() => createFn!(isReactive(value) ? [value] : value))
                }
              }),
            )
            currentNodes = reconciled ? [] : getFragmentChildNodes(fragment)
            currentText =
              primitive && currentNodes.length === 1 && currentNodes[0]?.nodeType === 3
                ? (currentNodes[0] as Text)
                : null
            currentRoot = primitive ? null : root
            initialHydrating = false
            if (primitive) destroyRoot(root)
            committed = !primitive
          } catch (error) {
            rollbackRootAfterFailure(root)
            throw error
          } finally {
            popRoot(prev)
            if (committed) flushOnMount(root)
          }
        }
      : undefined

  let dispose: Cleanup
  try {
    dispose = createRenderTransaction(() => {
      if (disposed || isRootDisposed(hostRoot)) return
      const parentNode = marker.parentNode as (ParentNode & Node) | null
      const root = createRootContext(hostRoot)
      configureRootForDOMParent(root, parentNode ?? parent, markerOwnerDocument)
      const hydrationStart = takeHydratedInsertStart?.(marker)
      // A template-only text slot never materializes a VNode. Still claim
      // its range, including strict mismatch diagnostics and repair. Ordinary
      // insert calls without a materializer keep the legacy behavior.
      if (
        claims &&
        hydrateInitialContent &&
        isHydratingActive() &&
        initialHydrating &&
        hydrationStart &&
        (createFn || !general)
      ) {
        hydrateInitialContent(currentText ?? hydrationStart, root)
        return
      }
      const evaluationRoot = pushRoot(root)
      let value: FictNode
      try {
        value = readValue()
      } catch (error) {
        rollbackRootAfterFailure(root)
        throw error
      } finally {
        popRoot(evaluationRoot)
      }
      if (disposed || isRootDisposed(root) || isRootDisposed(hostRoot)) {
        destroyRoot(root)
        return
      }
      if (isPrimitiveChild(value)) {
        destroyRoot(root)
        if (currentRoot) clearCurrentNodes()
        if (!parentNode) {
          clearCurrentNodes()
          return
        }
        const textValue = value == null || typeof value === 'boolean' ? '' : String(value)
        const shouldInsert = value != null && typeof value !== 'boolean'
        setTextNode(textValue, shouldInsert, parentNode)
        initialHydrating = false
        return
      }

      try {
        if (
          general &&
          Array.isArray(value) &&
          withRootContext(root, () => reconcileKeys(value, root, false))
        ) {
          initialHydrating = false
          flushOnMount(root)
          return
        }
        clearCurrentNodes()
      } catch (error) {
        if (currentRoot !== root) rollbackRootAfterFailure(root)
        throw error
      }
      if (disposed || isRootDisposed(root) || isRootDisposed(hostRoot)) {
        destroyRoot(root)
        return
      }

      const prev = pushRoot(root)
      let nodes: Node[] = []
      let committed = false
      let released = false
      const release = () => {
        if (released) return
        released = true
        if (currentRoot === root) currentRoot = null
        if (currentNodes === nodes) currentNodes = []
        releaseChildNodes(root, nodes)
      }
      try {
        const ownerDocument = root.ownerDocument ?? markerOwnerDocument
        let hydrationScopeHost: ChildNode | null = null
        if (claims) {
          if (
            isHydratingActive() &&
            initialHydrating &&
            value !== null &&
            typeof value === 'object' &&
            !Array.isArray(value) &&
            typeof (value as FictVNode).type === 'function' &&
            marker.previousSibling?.nodeType === 1 &&
            (marker.previousSibling as Element).localName.toLowerCase() === 'fict-host' &&
            (marker.previousSibling as Element).hasAttribute('data-fict-host')
          ) {
            hydrationScopeHost = marker.previousSibling
          }
        }
        const createValue = () =>
          general ? general.materializeChild(value, createFn, ownerDocument) : createFn!(value)

        let newNode: Node | Node[]
        if (claims && hydrationScopeHost && parentNode) {
          newNode = hydrateRange(
            hydrationScopeHost,
            marker,
            parentNode.ownerDocument ?? markerOwnerDocument,
            () => untrack(createValue),
          )
        } else {
          newNode = untrack(createValue)
        }

        if (general) {
          nodes = general.toNodeArray(newNode, ownerDocument)
        } else {
          // The closed component factory always returns a single DOM node.
          const node = newNode as Node
          nodes = node.nodeType === 11 ? getFragmentChildNodes(node) : [node]
        }
        if (disposed || isRootDisposed(root) || isRootDisposed(hostRoot)) {
          release()
          return
        }
        if (root.suspended && !root.graphSuspended) {
          initialHydrating = false
          release()
          return
        }
        if (parentNode && !hydrationScopeHost) {
          nodes = insertNodesBefore(parentNode, nodes, marker)
        }
        if (disposed || isRootDisposed(root) || isRootDisposed(hostRoot)) {
          release()
          return
        }
        currentRoot = root
        currentNodes = nodes
        initialHydrating = false
        committed = true
      } catch (err) {
        initialHydrating = false
        handleChildError(err, root)
        if (!root.rollingBack) release()
      } finally {
        popRoot(prev)
        if (committed) flushOnMount(root)
        // Only a rejected child still needs rollback after restoring the parent.
        else if (!released) tryRollback(release, undefined)
      }
    })
  } catch (error) {
    tryRollback(clearCurrentNodes, undefined)
    if (ownsMarker) tryRollback(removeNodes, [marker])
    throw error
  }

  const cleanup = () => {
    if (disposed) return
    disposed = true
    try {
      dispose()
    } finally {
      try {
        clearCurrentNodes()
      } finally {
        if (ownsMarker) {
          marker.parentNode?.removeChild(marker)
        }
      }
    }
  }
  registerRootCleanup(cleanup)
  return cleanup
}

/**
 * Insert reactive content between two marker comments.
 * Supports hydration by claiming existing nodes between markers.
 */
export function insertBetween(
  start: Comment,
  end: Comment,
  getValue: () => FictNode,
  createElementFn?: CreateElementFn,
): Cleanup {
  const hostRoot = getCurrentRoot()
  const markerOwnerDocument = start.ownerDocument ?? end.ownerDocument ?? document
  let currentNodes: Node[] = []
  let currentText: Text | null = null
  let currentRoot: RootContext | null = null
  let initialHydrating = __fictIsHydrating()
  let disposed = false

  const collectBetween = () => nodesBetween(start, end)

  const clearCurrentNodes = () => {
    const root = currentRoot
    const nodes = currentNodes
    currentRoot = null
    currentNodes = []
    releaseChildNodes(root, nodes)
  }

  const setTextNode = (textValue: string, shouldInsert: boolean) => {
    const parentNode = start.parentNode as (ParentNode & Node) | null
    if (!currentText) {
      currentText = (parentNode?.ownerDocument ?? markerOwnerDocument).createTextNode(textValue)
    } else if (currentText.data !== textValue) {
      currentText.data = textValue
      syncSelectValue(currentText)
    }

    if (!shouldInsert) {
      clearCurrentNodes()
      return
    }

    if (currentNodes.length === 1 && currentNodes[0] === currentText) {
      return
    }

    clearCurrentNodes()
    if (parentNode) {
      const insertedNodes = insertNodesBefore(parentNode, [currentText], end)
      currentText = (insertedNodes[0] as Text | undefined) ?? currentText
      currentNodes = insertedNodes
    }
  }

  let dispose: Cleanup
  try {
    dispose = createRenderTransaction(() => {
      if (disposed || isRootDisposed(hostRoot)) return
      const parentNode = start.parentNode as (ParentNode & Node) | null
      const root = createRootContext(hostRoot)
      configureRootForDOMParent(root, parentNode, markerOwnerDocument)
      const evaluationRoot = pushRoot(root)
      let value: FictNode
      try {
        value = getValue()
      } catch (error) {
        rollbackRootAfterFailure(root)
        if (initialHydrating) {
          currentNodes = collectBetween()
          initialHydrating = false
        }
        throw error
      } finally {
        popRoot(evaluationRoot)
      }
      if (disposed || isRootDisposed(root) || isRootDisposed(hostRoot)) {
        destroyRoot(root)
        return
      }
      if (isPrimitiveChild(value)) {
        destroyRoot(root)
        if (isHydratingActive() && initialHydrating && parentNode) {
          const existing = collectBetween()
          if (existing.length > 0) {
            currentNodes = existing
            const only = existing.length === 1 ? existing[0] : null
            currentText = only && only.nodeType === 3 ? (only as Text) : null
          }
        }
        if (currentRoot) clearCurrentNodes()
        if (!parentNode) {
          clearCurrentNodes()
          return
        }
        const textValue = value == null || typeof value === 'boolean' ? '' : String(value)
        const shouldInsert = value != null && typeof value !== 'boolean'
        setTextNode(textValue, shouldInsert)
        initialHydrating = false
        return
      }

      try {
        clearCurrentNodes()
      } catch (error) {
        rollbackRootAfterFailure(root)
        throw error
      }
      if (disposed || isRootDisposed(root) || isRootDisposed(hostRoot)) {
        destroyRoot(root)
        return
      }

      const prev = pushRoot(root)
      let nodes: Node[]
      let ownedNodes: Node[] = []
      let committed = false
      let released = false
      const release = () => {
        if (released) return
        released = true
        if (currentRoot === root) currentRoot = null
        if (currentNodes === ownedNodes) currentNodes = []
        releaseChildNodes(root, ownedNodes)
      }
      try {
        let newNode: Node | Node[] = undefined as unknown as Node | Node[]
        const ownerDocument = parentNode?.ownerDocument ?? markerOwnerDocument
        const createValue = () => materializeChild(value, createElementFn, ownerDocument)

        if (isHydratingActive() && initialHydrating && parentNode) {
          hydrateRange(
            start.nextSibling,
            end,
            parentNode.ownerDocument ?? markerOwnerDocument,
            () => {
              newNode = untrack(createValue)
            },
          )
        } else {
          newNode = untrack(createValue)
        }

        nodes = toNodeArray(newNode, ownerDocument)
        if (disposed || isRootDisposed(root) || isRootDisposed(hostRoot)) {
          release()
          return
        }
        ownedNodes = nodes
        if (root.suspended && !root.graphSuspended) {
          if (initialHydrating) {
            currentNodes = collectBetween()
            ownedNodes = []
            initialHydrating = false
          }
          release()
          return
        }
        if (parentNode && !initialHydrating) {
          nodes = insertNodesBefore(parentNode, nodes, end)
        }
        ownedNodes = initialHydrating ? collectBetween() : nodes
        if (disposed || isRootDisposed(root) || isRootDisposed(hostRoot)) {
          release()
          return
        }
        currentRoot = root
        currentNodes = ownedNodes
        initialHydrating = false
        committed = true
      } catch (err) {
        if (initialHydrating) {
          currentNodes = collectBetween()
          ownedNodes = []
          initialHydrating = false
        }
        handleChildError(err, root)
        if (!root.rollingBack) release()
      } finally {
        popRoot(prev)
        if (committed) flushOnMount(root)
        // Only a rejected child still needs rollback after restoring the parent.
        else if (!released) tryRollback(release, undefined)
      }
    })
  } catch (error) {
    tryRollback(clearCurrentNodes, undefined)
    throw error
  }

  const cleanup = () => {
    if (disposed) return
    disposed = true
    try {
      dispose()
    } finally {
      clearCurrentNodes()
    }
  }
  registerRootCleanup(cleanup)
  return cleanup
}

// ============================================================================
// Conditional Rendering
// ============================================================================

function rejectBranch(error: unknown, root: RootContext): void {
  try {
    handleChildError(error, root)
  } finally {
    if (root.rollingBack) rollbackRootAfterFailure(root)
    else destroyRoot(root)
  }
}

/**
 * Create a conditional rendering binding.
 * Efficiently renders one of two branches based on a condition.
 *
 * This is an optimized version for `{condition ? <A /> : <B />}` patterns
 * where both branches are known statically.
 *
 * @example
 * ```ts
 * // Compiler output for {show ? <A /> : <B />}
 * createConditional(
 *   () => $show(),
 *   () => jsx(A, {}),
 *   () => jsx(B, {}),
 *   createElement
 * )
 * ```
 */
export function createConditional(
  condition: () => unknown,
  renderTrue: () => FictNode,
  createElementFn: CreateElementFn,
  renderFalse?: () => FictNode,
  startOverride?: Comment,
  endOverride?: Comment,
  options?: ConditionalBindingOptions,
): BindingHandle {
  const trackBranchReads = options?.trackBranchReads === true
  const hostRoot = getCurrentRoot()
  const useProvided = !!(startOverride && endOverride)
  const hydratedRange = useProvided ? null : claimConditionalRange()
  const hydrationRepair = useProvided || hydratedRange ? null : getPendingHydrationRepairToken()
  const markerOwnerDocument =
    startOverride?.ownerDocument ??
    endOverride?.ownerDocument ??
    hostRoot?.ownerDocument ??
    document
  const startMarker = useProvided
    ? startOverride!
    : (hydratedRange?.start ?? markerOwnerDocument.createComment('fict:cond:start'))
  const endMarker = useProvided
    ? endOverride!
    : (hydratedRange?.end ?? markerOwnerDocument.createComment('fict:cond:end'))
  const fragment = useProvided ? startMarker : markerOwnerDocument.createDocumentFragment()
  if (!useProvided && !hydratedRange) {
    ;(fragment as DocumentFragment).append(startMarker, endMarker)
  }

  let currentNodes: Node[] = []
  let currentRoot: RootContext | null = null
  let lastCondition: boolean | undefined = undefined
  let pendingRender = false
  let initialHydrating = useProvided ? __fictIsHydrating() : !!hydratedRange
  let disposed = false
  const clearCurrentBranch = () => {
    const root = currentRoot
    const nodes = currentNodes
    currentRoot = null
    currentNodes = []
    releaseChildNodes(root, nodes)
  }

  const collectBetween = () => nodesBetween(startMarker, endMarker)

  // Use computed to memoize condition value - this prevents the effect from
  // re-running when condition dependencies change but the boolean result stays same.
  // This is critical because re-running the effect would purge child effect deps
  // (like bindText) even if we early-return, breaking fine-grained reactivity.
  const conditionMemo = computed(() => {
    const value = condition()
    // AND returns its falsy operand. Reuse the evaluated value for its branch,
    // and only collapse truthy operands to a shared branch key.
    return options?.preserveFalsy && !value ? value : !!value
  })

  const prepareBranch = (
    render: (() => FictNode) | undefined,
    parent: ParentNode & Node,
    deferRefs: boolean,
  ): { root: RootContext | null; nodes: Node[]; handled: boolean } => {
    if (!render) {
      return { root: null, nodes: [], handled: false }
    }

    const root = createRootContext(hostRoot)
    configureRootForDOMParent(root, parent, markerOwnerDocument)
    if (deferRefs) {
      deferRootRefAssignments(root)
    }

    const prevRender = pushRoot(root)
    let output: FictNode | undefined
    try {
      // Use untrack for ordinary branches so nested signal reads do not make
      // the conditional effect own child dependencies.
      output = trackBranchReads ? render() : untrack(render)
    } catch (err) {
      rejectBranch(err, root)
      return { root: null, nodes: [], handled: true }
    } finally {
      popRoot(prevRender)
    }

    const prevCreate = pushRoot(root)
    try {
      if (output == null || output === false) {
        return { root, nodes: [], handled: false }
      }
      const el = untrack(() => createElementFn(output))
      return {
        root,
        nodes: toNodeArray(el, root.ownerDocument ?? markerOwnerDocument),
        handled: false,
      }
    } catch (err) {
      rejectBranch(err, root)
      return { root: null, nodes: [], handled: true }
    } finally {
      popRoot(prevCreate)
    }
  }

  const commitBranch = (
    cond: boolean,
    root: RootContext | null,
    nodes: Node[],
    parent: ParentNode & Node,
  ): void => {
    const previousRoot = currentRoot
    const previousNodes = currentNodes
    let inserted = false

    try {
      if (nodes.length > 0) {
        nodes = insertNodesBefore(parent, nodes, endMarker)
      }
      inserted = true

      currentNodes = nodes
      currentRoot = root
      lastCondition = cond

      try {
        if (previousRoot) {
          destroyRoot(previousRoot)
        }
      } finally {
        removeNodes(previousNodes)
      }

      if (root) {
        flushDeferredRefAssignments(root)
        flushOnMount(root)
      }
    } catch (err) {
      if (!inserted) {
        tryRollback(removeNodes, nodes)
        if (root) rollbackRootAfterFailure(root)
        currentNodes = previousNodes
        currentRoot = previousRoot
      }
      throw err
    }
  }

  const runConditional = () => {
    let cond: boolean
    let conditionValue: unknown
    try {
      conditionValue = conditionMemo()
      cond = !!conditionValue
    } catch (error) {
      if (initialHydrating) {
        currentNodes = collectBetween()
        initialHydrating = false
      }
      throw error
    }
    const parent = startMarker.parentNode as (ParentNode & Node) | null
    if (!parent) {
      pendingRender = true
      return
    }
    pendingRender = false
    const renderFalseBranch = options?.preserveFalsy
      ? () => conditionValue as FictNode
      : renderFalse

    if (isHydratingActive() && initialHydrating) {
      initialHydrating = false
      lastCondition = cond

      const render = cond ? renderTrue : renderFalseBranch
      if (!render) {
        currentNodes = collectBetween()
        return
      }

      const root = createRootContext(hostRoot)
      configureRootForDOMParent(root, parent, markerOwnerDocument)
      const prev = pushRoot(root)
      let committed = false
      try {
        // Call render() INSIDE hydrateRange so that template() and insertBetween
        // see the correct hydration context for the conditional content
        hydrateRange(
          startMarker.nextSibling,
          endMarker,
          parent.ownerDocument ?? markerOwnerDocument,
          () => {
            const output = trackBranchReads ? render() : untrack(render)
            if (output == null || output === false) {
              return
            }
            untrack(() => createElementFn(output))
          },
        )
        currentNodes = collectBetween()
        currentRoot = root
        committed = true
      } catch (err) {
        currentNodes = collectBetween()
        rejectBranch(err, root)
      } finally {
        popRoot(prev)
        if (committed) {
          flushOnMount(root)
        }
      }
      return
    }

    if (!trackBranchReads && !(options?.preserveFalsy && !cond)) {
      if (lastCondition === cond && currentNodes.length > 0) {
        return
      }
      if (lastCondition === cond && lastCondition === false && renderFalse === undefined) {
        return
      }
    } else if (lastCondition === cond) {
      const render = cond ? renderTrue : renderFalseBranch
      const next = prepareBranch(render, parent, true)
      if (next.handled) {
        return
      }

      commitBranch(cond, next.root, next.nodes, parent)
      return
    }

    const render = cond ? renderTrue : renderFalseBranch
    const next = prepareBranch(render, parent, lastCondition !== undefined)
    if (next.handled) {
      return
    }
    commitBranch(cond, next.root, next.nodes, parent)
  }

  let dispose: Cleanup
  const restoreHydrationClaims = suppressHydrationClaimsForPendingRepair(hydrationRepair)
  try {
    dispose = createRenderTransaction(runConditional)
  } catch (error) {
    tryRollback(clearCurrentBranch, undefined)
    throw error
  } finally {
    restoreHydrationClaims()
  }

  return {
    marker: hydratedRange
      ? hydratedRangeFragment(startMarker, endMarker)
      : (finalizePendingHydrationRepair(hydrationRepair, fragment) as Comment | DocumentFragment),
    flush: () => {
      if (disposed) return
      if (pendingRender) {
        runConditional()
      }
    },
    dispose: () => {
      if (disposed) return
      disposed = true
      try {
        dispose()
      } finally {
        try {
          clearCurrentBranch()
        } finally {
          startMarker.parentNode?.removeChild(startMarker)
          endMarker.parentNode?.removeChild(endMarker)
        }
      }
    },
  }
}
