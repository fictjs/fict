import { nodesBetween, setEventErrorRoot, EventErrorOwner } from './binding'
import {
  createBoundaryAttempt,
  finishBoundaryOutput,
  initBoundaryMarkers,
  readBoundaryChildren,
  rollbackBoundaryAttempt,
  watchResetKeys,
} from './boundary-children'
import { createElement } from './dom'
import { claims } from './hydration-claims'
import {
  createRootContext,
  destroyRoot,
  flushOnMount,
  currentRoot,
  registerErrorHandler,
  registerRootCleanup,
  type RootContext,
  withRootContext,
} from './lifecycle'
import { insertNodesBefore, removeNodes, toNodeArray } from './node-ops'
import { runOutsideComponentRender } from './render-phase'
import { scopeHost } from './resume-context'
import { untrack } from './signal'
import { captureBoundaryStream } from './ssr-stream'
import type { BaseProps, FictNode } from './types'

interface ErrorBoundaryProps extends BaseProps {
  fallback: FictNode | ((err: unknown, reset: () => void) => FictNode)
  onError?: (err: unknown) => void
  resetKeys?: unknown | (() => unknown)
}

// The server puts this comment in front of a fallback, so that the client can tell it from content.
function createResetHandle(reset: (() => void) | undefined) {
  return {
    run: () => reset?.(),
    release() {
      reset = undefined
    },
  }
}

export function ErrorBoundary(props: ErrorBoundaryProps): FictNode {
  const stream = captureBoundaryStream?.()
  const hostRoot = currentRoot
  const boundaryRoot = createRootContext(hostRoot)
  const markerOwnerDocument = hostRoot?.ownerDocument ?? document
  const hydratedRange = claims?.claimErrorBoundaryRange() ?? null
  const {
    startMarker,
    endMarker: marker,
    fragment,
    repair: hydrationRepair,
  } = initBoundaryMarkers(
    hydratedRange,
    markerOwnerDocument,
    'fict:error-boundary-start',
    'fict:error-boundary',
  )
  let initialHydration = !!(claims && hydratedRange)
  const serverFailed = !!(claims && hydratedRange && claims.stripFailedMarker(hydratedRange))

  let cleanup: (() => void) | undefined
  let activeNodes: Node[] = []
  let renderingFallback = false
  let disposing = false
  let disposed = false
  let renderGeneration = 0

  stream?.register(startMarker, marker, 'registerErrorBoundary')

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
      if (claims && initialHydration) {
        initialHydration = false
        claims.withHydrationRange(startMarker.nextSibling, marker, markerOwnerDocument, () => {})
      }
      return
    }

    const attempt = createBoundaryAttempt(parentRoot, boundaryRoot, () => eventOwner.release())
    const { root } = attempt
    const eventOwner = new EventErrorOwner(root)
    let streamBoundaryPushed = false
    const popStreamBoundary = () => {
      if (!streamBoundaryPushed) return
      streamBoundaryPushed = false
      stream?.pop()
    }
    const hydrate = !!(claims && initialHydration && renderingFallback === serverFailed)
    if (hydrate) initialHydration = false
    try {
      streamBoundaryPushed = stream?.push() ?? false
      const create = () => createElement(value)
      const output = untrack(() =>
        claims
          ? claims.runInRange(hydrate, startMarker, marker, markerOwnerDocument, create)
          : create(),
      )
      let nodes = toNodeArray(output, markerOwnerDocument)
      attempt.setNodes(nodes)
      if (generation !== renderGeneration) return attempt.destroy()
      const parentNode = marker.parentNode as (ParentNode & Node) | null
      if (claims && initialHydration) {
        initialHydration = false
        removeNodes(nodesBetween(startMarker, marker))
      }
      if (parentNode) {
        nodes = insertNodesBefore(parentNode, nodes, marker, hydrate)
        attempt.setNodes(nodes)
      }
      nodes.forEach(node => setEventErrorRoot(node, eventOwner))
      attempt.restore()
      flushOnMount(root)
      if (generation !== renderGeneration) return attempt.destroy()
      cleanup = attempt.release
      activeNodes = nodes
    } catch (err) {
      popStreamBoundary()
      rollbackBoundaryAttempt(root, attempt.destroy)
      if (renderingFallback || generation !== renderGeneration) throw err
      if (hydrate) initialHydration = true
      captureError(err)
    } finally {
      popStreamBoundary()
    }
  }

  const captureError = (err: unknown) => {
    if (claims?.isFailure(err)) throw err
    if (disposed) return
    if (disposing) {
      notifyError(err)
      return
    }
    stream?.suspend()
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
      const view = { type: renderFallback, props: {} }
      renderValue(scopeHost ? scopeHost.wrapFailed(markerOwnerDocument, view) : view, hostRoot)
      rendered = true
    } catch (nextErr) {
      fallbackError = nextErr
    }

    // A successfully mounted fallback is protected by its parent root. Keep
    // the synchronous guard set only when fallback rendering failed.
    if (rendered) renderingFallback = false
    notifyError(err)
    if (!rendered) throw fallbackError
    stream?.resolve()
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
      stream?.abandon()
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

  watchResetKeys(props.resetKeys, () => {
    renderingFallback = false
    renderValue(readBoundaryChildren(props))
  })

  return finishBoundaryOutput(hydratedRange, hydrationRepair, startMarker, marker, fragment)
}
