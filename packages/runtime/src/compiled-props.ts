// Compiled spreads can assign children. Plain VNode layers retain their own child ranges.
import {
  isReactive,
  releaseChildNodes,
  handleChildError,
  rollbackChildNodes,
  isRootDisposed,
  configureRootForDOMParent,
  rollbackRootAfterFailure,
  isPrimitiveChild,
  syncTextareaDefault,
  materializeChild,
  type SpreadLayer,
  registerSpreadLayer,
  propertyIsEnumerable,
  bindRef,
  updateSpreadLayer,
  assignProps,
} from './binding'
import { createElement } from './dom'
import { createRenderBinding, createRenderTransaction } from './effect'
import { reactive } from './function-markers'
import { hydrateChildren, __fictIsHydrating, isHydratingActive } from './hydration'
import {
  createRootContext,
  destroyRoot,
  flushOnMount,
  currentRoot as activeRoot,
  pushRoot,
  popRoot,
  registerRootCleanup,
  rejectValueRoot,
  replaceValueRoot,
  type RootContext,
} from './lifecycle'
import { toNodeArray } from './node-ops'
import { tryRollback } from './rollback'
import { syncSelectValue } from './select-value'
import { signal, untrack } from './signal'
import type { Cleanup, FictNode } from './types'

const CHILDREN_BINDING_CACHE = /* @__PURE__ */ Symbol('fict:children-binding-cache')
interface ChildrenBindingState {
  cleanup: Cleanup
  value: (next: FictNode) => void
  owner: RootContext | undefined
}

function resolveAssignedChildrenValue(value: FictNode | undefined): FictNode {
  if (typeof value === 'function') {
    return isReactive(value) ? (value as () => FictNode)() : null
  }
  return value ?? null
}

function bindAssignedChildren(node: Element, assigned: FictNode): ChildrenBindingState {
  const hostRoot = activeRoot
  const revision = signal(0)
  let version = 0
  let currentNodes: Node[] = []
  let currentText: Text | null = null
  let currentRoot: RootContext | null = null
  let valueRoot: RootContext | null = null
  let initialHydrating = __fictIsHydrating()
  let disposed = false

  const collectCurrentChildren = (): Node[] => Array.from(node.childNodes)

  const clearCurrentNodes = () => {
    const root = currentRoot
    const nodes = currentNodes
    currentRoot = null
    currentNodes = []
    currentText = null
    releaseChildNodes(root, nodes)
  }

  const releaseContent = () => {
    currentRoot ??= valueRoot
    clearCurrentNodes()
  }

  const setTextNode = (textValue: string, shouldInsert: boolean) => {
    if (!shouldInsert) {
      clearCurrentNodes()
      if (node.childNodes.length > 0) {
        node.replaceChildren()
        syncSelectValue(node)
      }
      initialHydrating = false
      return
    }

    if (isHydratingActive() && initialHydrating) {
      const hydratedNodes = collectCurrentChildren()
      if (hydratedNodes.length === 1 && hydratedNodes[0]?.nodeType === 3) {
        const hydratedText = hydratedNodes[0] as Text
        if (hydratedText.data !== textValue) {
          hydratedText.data = textValue
        }
        currentText = hydratedText
        currentNodes = [hydratedText]
        initialHydrating = false
        return
      }
    }

    const textNode = currentText ?? (node.ownerDocument ?? document).createTextNode(textValue)
    if (textNode.data !== textValue) {
      textNode.data = textValue
      syncSelectValue(textNode)
    }

    if (currentNodes.length === 1 && currentNodes[0] === textNode) {
      currentText = textNode
      return
    }

    clearCurrentNodes()

    node.replaceChildren(textNode)
    syncSelectValue(node)
    currentText = textNode
    currentNodes = [textNode]
    initialHydrating = false
  }

  let dispose: Cleanup
  try {
    dispose = createRenderTransaction(() => {
      if (disposed || isRootDisposed(hostRoot)) return
      revision()
      if (assigned === undefined) {
        valueRoot = replaceValueRoot(valueRoot, null)
        return
      }
      const root = createRootContext(hostRoot)
      configureRootForDOMParent(root, node, node.ownerDocument ?? document)
      const evaluationRoot = pushRoot(root)
      let value: FictNode
      try {
        value = resolveAssignedChildrenValue(assigned)
      } catch (error) {
        if (initialHydrating) {
          currentNodes = collectCurrentChildren()
          initialHydrating = false
        }
        valueRoot = rejectValueRoot(valueRoot, root, error, disposed)
        throw error
      } finally {
        popRoot(evaluationRoot)
      }
      if (disposed || isRootDisposed(root) || isRootDisposed(hostRoot)) {
        destroyRoot(root)
        return
      }
      if (isPrimitiveChild(value)) {
        valueRoot = replaceValueRoot(valueRoot, root)
        const textValue = value == null || typeof value === 'boolean' ? '' : String(value)
        const shouldInsert = value != null && typeof value !== 'boolean'
        setTextNode(textValue, shouldInsert)
        // The child effect can run after assign() has released the live value.
        syncTextareaDefault(node)
        return
      }

      try {
        valueRoot = replaceValueRoot(valueRoot, null)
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
      let currentHydratedNodes: Node[] | undefined
      let committed = false
      try {
        const ownerDocument = root.ownerDocument ?? document
        const newNode = untrack(() =>
          isHydratingActive() && initialHydrating
            ? // The array path of `createElement` keeps claimed nodes in their parent.
              hydrateChildren(node, () => createElement(isReactive(value) ? [value] : value))
            : materializeChild(value, createElement, ownerDocument),
        )

        nodes = toNodeArray(newNode, ownerDocument)
        ownedNodes = nodes
        if (disposed || isRootDisposed(root) || isRootDisposed(hostRoot)) {
          return
        }
        if (root.suspended && !root.graphSuspended) {
          if (initialHydrating) {
            currentNodes = collectCurrentChildren()
            ownedNodes = []
            initialHydrating = false
          }
          return
        }

        if (initialHydrating) {
          const hydratedNodes = collectCurrentChildren()
          const reuseHydratedNodes =
            hydratedNodes.length === nodes.length &&
            nodes.every((candidate, index) => candidate === hydratedNodes[index])
          if (reuseHydratedNodes) {
            currentHydratedNodes = hydratedNodes
          } else {
            node.replaceChildren(...nodes)
          }
        } else {
          node.replaceChildren(...nodes)
        }
        syncTextareaDefault(node)
        syncSelectValue(node)
        ownedNodes = currentHydratedNodes ?? nodes
        if (disposed || isRootDisposed(root) || isRootDisposed(hostRoot)) {
          return
        }
        currentRoot = root
        currentNodes = ownedNodes
        initialHydrating = false
        committed = true
      } catch (err) {
        if (initialHydrating) {
          currentNodes = collectCurrentChildren()
          ownedNodes = []
          initialHydrating = false
        }
        handleChildError(err, root)
      } finally {
        popRoot(prev)
        if (committed) flushOnMount(root)
        else if (root.rollingBack) rollbackChildNodes(root, ownedNodes)
        else releaseChildNodes(root, ownedNodes)
      }
    })
  } catch (error) {
    tryRollback(releaseContent, undefined)
    throw error
  }

  return {
    owner: hostRoot,
    value(next) {
      if (assigned === next) return
      assigned = next
      // Retire the old subtree before a property can replace its contents.
      // A version also handles removing and restoring the same child in a batch.
      revision(++version)
      if (next === undefined) clearCurrentNodes()
    },
    cleanup() {
      if (disposed) return
      disposed = true
      try {
        dispose()
      } finally {
        releaseContent()
      }
    },
  }
}

function updateChildrenBinding(node: Element, value: FictNode): void {
  const host = node as { [CHILDREN_BINDING_CACHE]?: ChildrenBindingState }
  const state = host[CHILDREN_BINDING_CACHE]
  if (state && state.owner === activeRoot) return state.value(value)
  if (state) {
    delete host[CHILDREN_BINDING_CACHE]
    state.cleanup()
  }
  if (value === undefined) return

  const next = untrack(() => bindAssignedChildren(node, value))
  host[CHILDREN_BINDING_CACHE] = next
  registerRootCleanup(() => {
    if (host[CHILDREN_BINDING_CACHE] === next) delete host[CHILDREN_BINDING_CACHE]
    next.cleanup()
  })
}

// ============================================================================
// Spread Props
// ============================================================================

/**
 * Apply spread props to an element with reactive updates.
 * This handles dynamic spread like `<div {...props}>`.
 *
 * @param node - The element to apply props to
 * @param props - The props object (may have reactive getters)
 * @param isSVG - Whether this is an SVG element
 * @param skipChildren - Whether to skip children handling
 * @returns The previous props for tracking changes
 *
 * @example
 * ```ts
 * // Compiler output for <div {...props} />
 * spread(el, props, false, false)
 * ```
 */
export function spread(
  node: Element,
  props: Record<string, unknown> | (() => Record<string, unknown>) = {},
  namespace: boolean | 'mathml' = false,
  skipChildren = false,
  exclude: readonly string[] = [],
): Record<string, unknown> {
  const excludedProps = exclude.length > 0 ? new Set(exclude) : undefined
  const layer: SpreadLayer = {
    props: {},
    owner: activeRoot,
    excludedProps,
    namespace,
    skipChildren,
  }
  const spreadState = registerSpreadLayer(node, layer)
  spreadState.writeChildren = updateChildrenBinding
  const resolveProps = (): Record<string, unknown> => {
    const next = typeof props === 'function' ? (props as () => Record<string, unknown>)() : props
    if (!next || typeof next !== 'object') return {}
    return next
  }
  const resolveRef = (): unknown => {
    const next = resolveProps()
    return propertyIsEnumerable.call(next, 'ref') ? next.ref : null
  }

  // Handle ref
  if (!excludedProps?.has('ref')) {
    bindRef(node, (typeof props === 'function' ? reactive(resolveRef) : resolveRef()) ?? null)
  }

  // Handle all other props
  createRenderBinding(
    () => {
      const props = resolveProps()
      const snapshot = Object.create(null) as Record<string, unknown>
      for (const key of Object.keys(props)) snapshot[key] = props[key]
      return snapshot
    },
    next => updateSpreadLayer(node, spreadState, layer, next),
  )

  return spreadState.prevProps
}

/**
 * Assign props to a node, tracking previous values for efficient updates.
 * This is the core prop assignment logic used by spread.
 *
 * @param node - The element to assign props to
 * @param props - New props object
 * @param isSVG - Whether this is an SVG element
 * @param skipChildren - Whether to skip children handling
 * @param prevProps - Previous props for comparison
 * @param skipRef - Whether to skip ref handling
 */
export function assign(
  node: Element,
  props: Record<string, unknown>,
  namespace: boolean | 'mathml' = false,
  skipChildren = false,
  prevProps: Record<string, unknown> = {},
  skipRef = false,
  excludedProps?: ReadonlySet<string>,
  owners?: Record<string, RootContext | undefined>,
): void {
  assignProps(
    node,
    props,
    namespace,
    skipChildren ? undefined : updateChildrenBinding,
    prevProps,
    skipRef,
    excludedProps,
    owners,
  )
}
