import { ASYNC_CONSUMER_ERROR, isAsyncPending } from './async-state'
import {
  createBoundaryAttempt,
  finishBoundaryOutput,
  initBoundaryMarkers,
  readBoundaryChildren,
  rollbackBoundaryAttempt,
  watchResetKeys,
} from './boundary-children'
import { createElement } from './dom'
import { isCommentLike } from './dom-guards'
import { claims } from './hydration-claims'
import {
  createRootContext,
  destroyRoot,
  flushOnMount,
  flushDeferredMounts,
  currentRoot,
  handleError,
  handleSuspend,
  registerRootCleanup,
  registerSuspenseHandler,
  withRootContext,
  type MountBoundary,
} from './lifecycle'
import { insertNodesBefore, removeNodes, toNodeArray } from './node-ops'
import { createSignal, hasAsyncReadConsumer, registerAsyncSuspension, untrack } from './signal'
import { captureSSRSession } from './ssr-current'
import { captureBoundaryStream } from './ssr-stream'
import { retainSuspenseToken } from './suspense-lease'
import type { BaseProps, FictNode, SuspenseToken } from './types'

export interface SuspenseProps extends BaseProps {
  fallback?: FictNode | ((err?: unknown) => FictNode)
  onResolve?: () => void
  onReject?: (err: unknown) => void
  resetKeys?: unknown | (() => unknown)
}

export interface SuspenseHandle {
  token: SuspenseToken
  resolve: () => void
  reject: (err: unknown) => void
}

export function createSuspenseToken(): SuspenseHandle {
  let resolve!: () => void
  let reject!: (err: unknown) => void
  const promise = new Promise<void>((res, rej) => {
    resolve = res
    reject = rej
  })
  return {
    token: {
      then: promise.then.bind(promise),
    },
    resolve,
    reject,
  }
}

const isThenable = (value: unknown): value is PromiseLike<unknown> =>
  (typeof value === 'object' || typeof value === 'function') &&
  value !== null &&
  typeof (value as PromiseLike<unknown>).then === 'function'

// A PromiseLike may keep its reactions forever. Give each epoch a revocable
// pair of callbacks outside the boundary's closure, with a fresh pair of
// forwarding functions on every subscription (including repeated tokens).
function createTokenReplay(
  resolve: (() => void) | undefined,
  reject: ((error: unknown) => void) | undefined,
) {
  return {
    listen(token: PromiseLike<unknown>) {
      token.then(
        () => {
          resolve?.()
        },
        error => {
          reject?.(error)
        },
      )
    },
    release() {
      resolve = reject = undefined
    },
  }
}

export function Suspense(props: SuspenseProps): FictNode {
  const stream = captureBoundaryStream?.()
  const runInCapturedSSRSession = captureSSRSession()
  const pending = createSignal(0)
  const readPending = () => untrack(pending)
  let resolvedOnce = false
  let epoch = 0
  const hostRoot = currentRoot
  const boundaryRoot = createRootContext(hostRoot)
  const markerOwnerDocument = hostRoot?.ownerDocument ?? document

  const toFallback = (err?: unknown) =>
    typeof props.fallback === 'function'
      ? (props.fallback as (e?: unknown) => FictNode)(err)
      : props.fallback

  const cleanupActive = () => {
    renderGeneration++
    const currentCleanup = cleanup
    const currentNodes = activeNodes
    cleanup = undefined
    activeNodes = []
    activeRoot = undefined
    try {
      currentCleanup?.()
    } finally {
      if (currentNodes.length) removeNodes(currentNodes)
    }
  }

  const cleanupParked = () => {
    const previous = parked
    parked = undefined
    previous?.cleanup()
  }

  const showGraphFallback = () => {
    if (renderingMain || disposed || parked) return
    if (!parked && cleanup && activeRoot) {
      const fragment = markerOwnerDocument.createDocumentFragment()
      const nodes = activeNodes
      parked = { cleanup, fragment, root: activeRoot }
      cleanup = undefined
      activeNodes = []
      activeRoot = undefined
      // Dynamic top-level bindings can have added nodes since initial rendering.
      // Keep the live marker range, then retain its fragment as that range evolves.
      if (nodes.some(node => node.parentNode === endMarker.parentNode)) {
        let cursor = startMarker.nextSibling
        while (cursor && cursor !== endMarker) {
          const next = cursor.nextSibling
          fragment.appendChild(cursor)
          cursor = next
        }
      } else {
        for (const node of nodes) fragment.appendChild(node)
      }
    }
    renderView(readFallback(), hostRoot)
  }

  const restoreGraphView = () => {
    if (!parked || disposed) return false
    const previous = parked
    const generation = renderGeneration + 1
    cleanupActive()
    if (disposed || generation !== renderGeneration || parked !== previous) {
      previous.cleanup()
      return true
    }
    if (readPending() > 0) {
      // Fallback cleanup can synchronously invalidate the retained view.
      renderView(readFallback(), hostRoot)
      return true
    }
    parked = undefined
    const parent = endMarker.parentNode as (ParentNode & Node) | null
    const nodes = Array.from(previous.fragment.childNodes)
    activeNodes = parent ? insertNodesBefore(parent, nodes, endMarker) : nodes
    cleanup = previous.cleanup
    activeRoot = previous.root
    previous.root.suspended = false
    flushOnMount(previous.root)
    flushDeferredMounts(mountBoundary)
    return true
  }

  const renderView = (view: FictNode | null, parentRoot = boundaryRoot) => {
    if (disposed) return
    const generation = renderGeneration + 1
    cleanupActive()

    if (disposed || generation !== renderGeneration) {
      return
    }
    if (view == null || view === false) {
      if (claims && initialHydration) {
        initialHydration = false
        claims.withHydrationRange(startMarker.nextSibling, endMarker, markerOwnerDocument, () => {})
      }
      return
    }
    const isCurrent = () => !disposed && generation === renderGeneration
    const isMain = parentRoot === boundaryRoot
    const attempt = createBoundaryAttempt(parentRoot, boundaryRoot)
    const { root } = attempt
    let boundaryPushed = false
    const hydrate = initialHydration
    try {
      boundaryPushed = stream?.push() ?? false
      if (isMain) renderingMain++
      let output: ReturnType<typeof createElement>
      try {
        initialHydration = false
        const create = () => createElement(view)
        output = untrack(() =>
          claims
            ? claims.runInRange(hydrate, startMarker, endMarker, markerOwnerDocument, create)
            : create(),
        )
      } finally {
        if (isMain) renderingMain--
      }
      let nodes = toNodeArray(output, markerOwnerDocument)
      attempt.setNodes(nodes)
      if (!isCurrent()) return attempt.destroy()
      const suspendedAttempt =
        (isMain && graphWaits > 0) ||
        (root.suspended && !root.graphSuspended) ||
        (nodes.length > 0 &&
          nodes.every(
            node => isCommentLike(node, markerOwnerDocument) && node.data === 'fict:suspend',
          ))
      if (suspendedAttempt) {
        if (isMain && graphWaits > 0) {
          attempt.restore()
          cleanup = attempt.destroy
          activeNodes = nodes
          activeRoot = root
          showGraphFallback()
          return
        }
        return attempt.destroy()
      }
      const parentNode = endMarker.parentNode as (ParentNode & Node) | null
      if (parentNode) {
        nodes = insertNodesBefore(parentNode, nodes, endMarker, hydrate)
        attempt.setNodes(nodes)
      }
      attempt.restore()
      flushOnMount(root)
      if (!isCurrent()) return attempt.destroy()
      cleanup = attempt.destroy
      activeNodes = nodes
      activeRoot = isMain ? root : undefined
      if (isMain) flushDeferredMounts(mountBoundary)
    } catch (err) {
      rollbackBoundaryAttempt(root, attempt.destroy)
      if (!handleError(err, { source: 'render' }, hostRoot)) throw err
    } finally {
      if (boundaryPushed) stream?.pop()
    }
  }

  const hydratedRange = claims?.claimSuspenseRange() ?? null
  const {
    startMarker,
    endMarker,
    fragment,
    repair: hydrationRepair,
  } = initBoundaryMarkers(
    hydratedRange,
    markerOwnerDocument,
    'fict:suspense-start',
    'fict:suspense-end',
  )
  let initialHydration = !!hydratedRange
  let cleanup: (() => void) | undefined
  let activeNodes: Node[] = []
  let disposed = false
  let renderGeneration = 0
  let renderingMain = 0
  let activeRoot: ReturnType<typeof createRootContext> | undefined
  let parked:
    | {
        fragment: DocumentFragment
        root: ReturnType<typeof createRootContext>
        cleanup: () => void
      }
    | undefined
  // Each registered consumer releases its wait exactly once. We only
  // need to know whether any wait remains, even when tokens are shared.
  let graphWaits = 0
  let legacyLeases: Set<() => void> | undefined
  const releaseLegacyLeases = () => {
    const leases = legacyLeases
    legacyLeases = undefined
    if (leases) for (const release of leases) release()
  }
  const mountBoundary: MountBoundary = {
    parent: hostRoot?.mountBoundary,
    shouldDefer: () => renderingMain > 0 || !!parked || readPending() > 0,
  }
  boundaryRoot.mountBoundary = mountBoundary

  stream?.register(startMarker, endMarker, 'registerBoundary')

  const onResolveMaybe = (): boolean => {
    if (resolvedOnce) return true
    resolvedOnce = true
    try {
      props.onResolve?.()
    } catch (resolveError) {
      if (!handleError(resolveError, { source: 'render' }, hostRoot)) {
        if (stream?.report(resolveError)) return false
        throw resolveError
      }
    }
    return true
  }

  const isSettledInEpoch = (expectedEpoch: number) =>
    !disposed && epoch === expectedEpoch && readPending() === 0

  const scheduleStreamResolution = (expectedEpoch: number) => {
    stream?.scheduleResolution(
      runInCapturedSSRSession,
      () => epoch === expectedEpoch && readPending() === 0,
    )
  }

  const readFallback = (): FictNode => {
    try {
      return untrack(toFallback)
    } catch (err) {
      if (isThenable(err)) {
        if (!handleSuspend(err, hostRoot)) throw err
      } else if (!handleError(err, { source: 'render' }, hostRoot)) {
        throw err
      }
      return null
    }
  }

  let graphRevealScheduled = false
  let graphRevealEpoch = 0
  const scheduleGraphReveal = (expectedEpoch: number) => {
    graphRevealEpoch = expectedEpoch
    if (graphRevealScheduled) return
    graphRevealScheduled = true
    // Readiness wakeups precede publication's effect flush. Reveal only after
    // consumers have committed or registered the next pending generation.
    void Promise.resolve().then(() => {
      runInCapturedSSRSession(() => {
        graphRevealScheduled = false
        const expectedEpoch = graphRevealEpoch
        if (!isSettledInEpoch(expectedEpoch)) return
        if (!restoreGraphView()) return
        if (isSettledInEpoch(expectedEpoch) && onResolveMaybe()) {
          if (isSettledInEpoch(expectedEpoch)) scheduleStreamResolution(expectedEpoch)
        }
      })
    })
  }

  const createReplay = (tokenEpoch: number) =>
    createTokenReplay(
      () => {
        runInCapturedSSRSession(() => {
          if (disposed) return
          // This prevents stale token resolutions from affecting state after
          // a reset. The order is important: check epoch first, then update state.
          if (epoch !== tokenEpoch) {
            // Token is stale (from before a reset), ignore it completely
            return
          }
          // Use Math.max as a defensive measure - pending should never go below 0,
          // but this protects against edge cases where a token might resolve twice
          // or after the component has been reset.
          const newPending = Math.max(0, pending() - 1)
          pending(newPending)
          if (newPending === 0) {
            // Directly render children instead of using switchView
            // Retain completed requests across another suspended replay.
            // Release only after the entire view has attached live readers.
            renderView(readBoundaryChildren(props))
            // Rendering can immediately reveal another token. Only settle the
            // boundary after checking the live state produced by that render.
            if (isSettledInEpoch(tokenEpoch)) {
              releaseLegacyLeases()
              if (!onResolveMaybe()) return
              // onResolve can synchronously flush a reset (for example through
              // batch), which may register a new token before it returns.
              // Do not include `disposed` here: an outer ErrorBoundary may have
              // handled an onResolve error by disposing this boundary, while the
              // existing stream boundary still needs to settle.
              if (epoch !== tokenEpoch || readPending() !== 0) return
              scheduleStreamResolution(tokenEpoch)
            }
          }
        })
      },
      err => {
        runInCapturedSSRSession(() => {
          if (disposed) return
          // Same epoch check - ignore stale tokens
          if (epoch !== tokenEpoch) {
            return
          }
          const newPending = Math.max(0, pending() - 1)
          pending(newPending)
          let rejectionError = err
          try {
            props.onReject?.(err)
          } catch (callbackError) {
            rejectionError = callbackError
          }

          const handled = handleError(rejectionError, { source: 'render' }, hostRoot)
          if (!handled) {
            if (stream?.report(rejectionError)) return
            throw rejectionError
          }
          if (newPending === 0) stream?.resolve()
        })
      },
    )

  let replay: ReturnType<typeof createTokenReplay> | undefined
  const revokeReplay = () => {
    replay?.release()
    replay = undefined
  }

  withRootContext(boundaryRoot, () => {
    registerSuspenseHandler(token => {
      if (disposed) return false
      const thenable = isThenable(token) ? token : null
      if (!thenable) return false

      if (isAsyncPending(token)) {
        if (!hasAsyncReadConsumer()) throw new Error(ASYNC_CONSUMER_ERROR)
        const tokenEpoch = epoch
        const release = registerAsyncSuspension(thenable, () => {
          if (disposed || epoch !== tokenEpoch) return
          graphWaits--
          pending(Math.max(0, readPending() - 1))
          scheduleGraphReveal(tokenEpoch)
        })
        if (!release) return true
        graphWaits++
        pending(readPending() + 1)
        stream?.suspend()
        // A pending consumer owns its continuation. A branch change or disposal
        // releases its wait even when the original transport never settles.
        void Promise.resolve(thenable).then(release, release)
        if (!renderingMain) showGraphFallback()
        return true
      }

      if (disposed) return false
      // Capture before retain, stream hooks or fallback rendering can reset us.
      const listeners = (replay ??= createReplay(epoch))
      const releaseLease = retainSuspenseToken(thenable)
      if (releaseLease) (legacyLeases ??= new Set()).add(releaseLease)
      stream?.suspend()
      pending(readPending() + 1)
      // Directly render fallback instead of using switchView to avoid
      // triggering the effect which would cause duplicate renders
      // The fallback is outside this boundary's capture scope. A fallback
      // which suspends must bubble to a parent Suspense instead of recursively
      // asking this boundary to render the same fallback again.
      cleanupParked()
      renderView(readFallback(), hostRoot)

      listeners.listen(thenable)
      return true
    })
  })

  registerRootCleanup(() => {
    disposed = true
    revokeReplay()
    try {
      releaseLegacyLeases()
      stream?.abandon()
    } finally {
      try {
        cleanupActive()
      } finally {
        try {
          graphWaits = 0
          mountBoundary.deferred = undefined
          cleanupParked()
        } finally {
          destroyRoot(boundaryRoot)
        }
      }
    }
  })

  // Register ownership before rendering children, which can synchronously
  // suspend, fail, or destroy the host while this boundary is initializing.
  renderView(readBoundaryChildren(props))
  if (!parked) flushDeferredMounts(mountBoundary)

  watchResetKeys(props.resetKeys, () => {
    const resetEpoch = ++epoch
    revokeReplay()
    releaseLegacyLeases()
    graphWaits = 0
    cleanupParked()
    pending(0)
    resolvedOnce = false
    renderView(readBoundaryChildren(props))
    if (isSettledInEpoch(resetEpoch)) stream?.resolve()
  })

  return finishBoundaryOutput(hydratedRange, hydrationRepair, startMarker, endMarker, fragment)
}
