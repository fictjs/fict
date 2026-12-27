import { isReactive, reactive } from './binding'
import { createEffect } from './effect'
import { claims } from './hydration-claims'
import { Fragment } from './jsx'
import { createRootContext, destroyRoot, popRoot, pushRoot, type RootContext } from './lifecycle'
import { removeNodes } from './node-ops'
import { unwrapProps } from './props'
import { resetKeysChanged } from './reset-keys'
import { tryRollback } from './rollback'
import type { BaseProps, FictNode } from './types'

export function rollbackBoundaryAttempt(root: RootContext, dispose: () => void): void {
  root.rollingBack = true
  tryRollback(dispose, undefined)
}

export function createBoundaryAttempt(
  parentRoot: RootContext | undefined,
  boundaryRoot: RootContext,
  beforeRemove?: () => void,
) {
  const root = createRootContext(parentRoot)
  root.renderNamespace = boundaryRoot.renderNamespace
  const prev = pushRoot(root)
  let nodes: Node[] = []
  let popped = false
  let destroyed = false
  const restore = () => {
    if (popped) return
    popRoot(prev)
    popped = true
  }
  const release = () => {
    if (destroyed) return
    destroyed = true
    try {
      destroyRoot(root)
    } finally {
      beforeRemove?.()
      removeNodes(nodes)
    }
  }
  return {
    root,
    setNodes(next: Node[]) {
      nodes = next
    },
    getNodes: () => nodes,
    restore,
    release,
    destroy: () => {
      restore()
      release()
    },
  }
}

export function initBoundaryMarkers(
  hydratedRange: { start: Comment; end: Comment } | null,
  owner: Document,
  startTag: string,
  endTag: string,
): {
  startMarker: Comment
  endMarker: Comment
  fragment: DocumentFragment
  repair: object | null
} {
  const repair = claims && !hydratedRange ? claims.getRepairToken() : null
  const fragment = owner.createDocumentFragment()
  const startMarker = hydratedRange?.start ?? owner.createComment(startTag)
  const endMarker = hydratedRange?.end ?? owner.createComment(endTag)
  if (!hydratedRange) fragment.append(startMarker, endMarker)
  return { startMarker, endMarker, fragment, repair }
}

export function finishBoundaryOutput(
  hydratedRange: { start: Comment; end: Comment } | null,
  repair: object | null,
  startMarker: Comment,
  endMarker: Comment,
  fragment: DocumentFragment,
): FictNode {
  return claims
    ? hydratedRange
      ? claims.hydratedRangeFragment(startMarker, endMarker)
      : claims.repair(repair, fragment)
    : fragment
}

export function watchResetKeys(props: { resetKeys?: unknown }, onChange: () => void): void {
  if (!('resetKeys' in props)) return
  // Reading a compiled prop through the proxy is itself a tracked operation.
  const read = () => {
    const keys = props.resetKeys
    return isReactive(keys) ? keys() : keys
  }
  let prev = read()
  createEffect(() => {
    const next = read()
    const changed = resetKeysChanged(prev, next)
    prev = next
    if (changed) onChange()
  })
}

/** Keep a reactive children prop inside the boundary's owned child binding. */
export function readBoundaryChildren(props: BaseProps): FictNode {
  const raw = unwrapProps(props as Record<string, unknown>)
  const descriptor = Object.getOwnPropertyDescriptor(raw, 'children')
  if (!descriptor?.get && !isReactive(descriptor?.value)) return props.children ?? null

  return {
    type: Fragment,
    props: {
      children: reactive(() => {
        const value = props.children
        return isReactive(value) ? (value() as FictNode) : (value ?? null)
      }),
    },
  }
}
