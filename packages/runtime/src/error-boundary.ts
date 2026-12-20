import { isReactive, setEventErrorRoot, EventErrorOwner } from './binding'
import { readBoundaryChildren, rollbackBoundaryAttempt } from './boundary-children'
import { createElement } from './dom'
import { createEffect } from './effect'
import {
  claimErrorBoundaryRange,
  finalizePendingHydrationRepair,
  getPendingHydrationRepairToken,
  hydratedRangeFragment,
  isHydrationFailure,
  hydrateRange,
  withoutHydrationClaims,
} from './hydration'
import {
  createRootContext,
  destroyRoot,
  flushOnMount,
  getCurrentRoot,
  pushRoot,
  popRoot,
  registerErrorHandler,
  registerRootCleanup,
  type RootContext,
  withRootContext,
} from './lifecycle'
import { insertNodesBefore, removeNodes, toNodeArray } from './node-ops'
import { runOutsideComponentRender } from './render-phase'
import { resetKeysChanged } from './reset-keys'
import { untrack } from './signal'
import { __fictGetSSRStreamHooks, __fictPopSSRBoundary, __fictPushSSRBoundary } from './ssr-stream'
import type { BaseProps, FictNode } from './types'

interface ErrorBoundaryProps extends BaseProps {
  fallback: FictNode | ((err: unknown, reset?: () => void) => FictNode)
  onError?: (err: unknown) => void
  resetKeys?: unknown | (() => unknown)
}

// The fallback may keep its reset callback long after unmount. Only a
// live callback should own the render closure, props and original document.
function createResetHandle(reset: (() => void) | undefined) {
  return {
    run: () => reset?.(),
    release() {
      reset = undefined
    },
  }
}

export function ErrorBoundary(props: ErrorBoundaryProps): FictNode {
  const streamHooks = __fictGetSSRStreamHooks()
  const hostRoot = getCurrentRoot()
  const boundaryRoot = createRootContext(hostRoot)
  const markerOwnerDocument = hostRoot?.ownerDocument ?? document
  const hydratedRange = claimErrorBoundaryRange()
  const hydrationRepair = hydratedRange ? null : getPendingHydrationRepairToken()
  let initialHydration = !!hydratedRange
  const fragment = markerOwnerDocument.createDocumentFragment()
  const startMarker =
    hydratedRange?.start ?? markerOwnerDocument.createComment('fict:error-boundary-start')
  const marker = hydratedRange?.end ?? markerOwnerDocument.createComment('fict:error-boundary')
  if (!hydratedRange) fragment.append(startMarker, marker)

  let cleanup: (() => void) | undefined
  let activeNodes: Node[] = []
  let renderingFallback = false
  let disposing = false
  let disposed = false
  let renderGeneration = 0
  let streamBoundaryId: string | null = null
  let streamPending = false

  if (streamHooks?.registerErrorBoundary) {
    streamBoundaryId = streamHooks.registerErrorBoundary(startMarker, marker) ?? null
    if (streamBoundaryId) {
      startMarker.data = `fict:suspense-start:${streamBoundaryId}`
      marker.data = `fict:suspense-end:${streamBoundaryId}`
    }
  }

  let resetHandle: ReturnType<typeof createResetHandle> | undefined
  const notifyError = (err: unknown) =>
    runOutsideComponentRender(() => untrack(() => props.onError?.(err)))

  const renderValue = (
    value: FictNode | null,
    parentRoot: RootContext | undefined = boundaryRoot,
  ) => {
    if (disposing || disposed) return
    const generation = ++renderGeneration
    const previousCleanup = cleanup
    const previousNodes = activeNodes
    cleanup = undefined
    activeNodes = []
    try {
      previousCleanup?.()
    } finally {
      removeNodes(previousNodes)
    }

    // Cleanup may synchronously report an error and install a fallback. Do not
    // let the render which triggered that cleanup replace the newer attempt.
    if (generation !== renderGeneration) return

    if (value == null || value === false) {
      if (initialHydration) {
        initialHydration = false
        hydrateRange(startMarker.nextSibling, marker, markerOwnerDocument, () => {})
      }
      return
    }

    const root = createRootContext(parentRoot)
    // Delayed fallbacks must use the boundary call-site namespace, not the
    // host root's namespace after component invocation has returned.
    root.renderNamespace = boundaryRoot.renderNamespace
    const prev = pushRoot(root)
    let nodes: Node[] = []
    let streamBoundaryPushed = false
    let didPopRoot = false
    let attemptDestroyed = false
    const restoreRoot = () => {
      if (didPopRoot) return
      popRoot(prev)
      didPopRoot = true
    }
    const eventOwner = new EventErrorOwner(root)
    const release = () => {
      if (attemptDestroyed) return
      attemptDestroyed = true
      try {
        destroyRoot(root)
      } finally {
        // Events during cleanup still belong to this render. Revoke the
        // whole association before removing nodes, even on a failed mount.
        eventOwner.release()
        removeNodes(nodes)
      }
    }
    const destroyAttempt = () => {
      restoreRoot()
      release()
    }
    const popStreamBoundary = () => {
      if (!streamBoundaryPushed) return
      streamBoundaryPushed = false
      __fictPopSSRBoundary(streamBoundaryId ?? undefined)
    }
    try {
      if (streamBoundaryId) {
        __fictPushSSRBoundary(streamBoundaryId)
        streamBoundaryPushed = true
      }
      const hydrate = initialHydration
      initialHydration = false
      const output = untrack(() =>
        hydrate
          ? hydrateRange(startMarker.nextSibling, marker, markerOwnerDocument, () =>
              createElement(value),
            )
          : withoutHydrationClaims(() => createElement(value)),
      )
      nodes = toNodeArray(output, markerOwnerDocument)
      if (generation !== renderGeneration) {
        destroyAttempt()
        return
      }
      const parentNode = marker.parentNode as (ParentNode & Node) | null
      if (parentNode) {
        nodes = insertNodesBefore(parentNode, nodes, marker)
      }
      nodes.forEach(node => setEventErrorRoot(node, eventOwner))
      restoreRoot()
      flushOnMount(root)
      if (generation !== renderGeneration) {
        destroyAttempt()
        return
      }
    } catch (err) {
      popStreamBoundary()
      rollbackBoundaryAttempt(root, destroyAttempt)
      // Fall back immediately on render errors, avoid infinite recursion
      if (renderingFallback || generation !== renderGeneration) {
        throw err
      }
      captureError(err)
      return
    } finally {
      popStreamBoundary()
    }

    cleanup = release
    activeNodes = nodes
  }

  const captureError = (err: unknown) => {
    if (isHydrationFailure(err)) throw err
    if (disposed) return
    if (disposing) {
      notifyError(err)
      return
    }
    if (!streamPending && streamBoundaryId && streamHooks?.boundaryPending) {
      streamPending = true
      streamHooks.boundaryPending(streamBoundaryId)
    }
    renderingFallback = true
    let rendered = false
    let fallbackError: unknown
    try {
      // Eager JSX bindings and compiler hook slots must be created while the
      // fallback is rendering under its own root. This also routes errors
      // from the fallback to the enclosing boundary.
      function renderFallback(): FictNode {
        const fallback = props.fallback
        if (typeof fallback !== 'function') return fallback
        return fallback(err, (resetHandle ??= createResetHandle(reset)).run)
      }
      renderValue({ type: renderFallback, props: {} }, hostRoot)
      rendered = true
    } catch (nextErr) {
      fallbackError = nextErr
    }

    // A successfully mounted fallback is protected by its parent root. Keep
    // the synchronous guard set only when fallback rendering failed.
    if (rendered) renderingFallback = false
    notifyError(err)
    if (!rendered) throw fallbackError
    if (streamPending && streamBoundaryId && streamHooks?.boundaryResolved) {
      streamPending = false
      streamHooks.boundaryResolved(streamBoundaryId)
    }
  }

  const reset = () => {
    if (disposing || disposed) return
    renderingFallback = false
    renderValue(readBoundaryChildren(props))
  }

  registerRootCleanup(() => {
    disposing = true
    resetHandle?.release()
    renderGeneration++
    const release = cleanup
    cleanup = undefined
    activeNodes = []
    // The stream, active render and boundary each own resources. Complete
    // every teardown and report the first failure, including a thrown undefined.
    let failure: { error: unknown } | undefined
    try {
      if (streamBoundaryId && streamHooks?.boundaryAbandoned) {
        streamPending = false
        streamHooks.boundaryAbandoned(streamBoundaryId)
      }
    } catch (error) {
      failure = { error }
    }
    try {
      release?.()
    } catch (error) {
      failure ??= { error }
    }
    try {
      destroyRoot(boundaryRoot)
    } catch (error) {
      failure ??= { error }
    } finally {
      disposing = false
      disposed = true
    }
    if (failure) throw failure.error
  })

  // Register ownership before the initial render. A successful fallback can
  // still be followed by a throwing `onError`; in that case construction
  // aborts and the host root must be able to tear the fallback subtree down.
  renderValue(readBoundaryChildren(props))

  withRootContext(boundaryRoot, () => {
    registerErrorHandler(err => {
      if (renderingFallback) return false
      captureError(err)
      return true
    })
  })

  if (props.resetKeys !== undefined) {
    const getter = isReactive(props.resetKeys) ? props.resetKeys : undefined
    let prev = getter ? getter() : props.resetKeys
    createEffect(() => {
      const next = getter ? getter() : props.resetKeys
      if (resetKeysChanged(prev, next)) {
        prev = next
        renderingFallback = false
        renderValue(readBoundaryChildren(props))
      } else {
        prev = next
      }
    })
  }

  return hydratedRange
    ? hydratedRangeFragment(startMarker, marker)
    : finalizePendingHydrationRepair(hydrationRepair, fragment)
}
