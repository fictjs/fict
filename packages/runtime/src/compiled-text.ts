import { nodesBetween } from './binding'
import { createRenderBinding } from './effect'
import { claims } from './hydration-claims'
import { registerRootCleanup } from './lifecycle'
import { appendSlot, insertFreshNode, removeFreshNode, trackStart } from './node-ops'
import { tryRollback } from './rollback'
import { syncSelectValue } from './select-value'
import { takeHydratedInsertStart } from './template-path'
import type { Cleanup } from './types'

// This slot owns one Text. Let the normal range check repair missing,
// mismatched or extra server nodes without creating a dynamic child root.
function claimScalar(start: Node, marker: Node, value: string): Text {
  const owner = marker.ownerDocument!
  const parent = marker.parentNode
  const extra =
    start !== marker && start.nextSibling !== marker ? nodesBetween(start, marker) : undefined
  try {
    return claims!.withHydrationRange(start, marker, owner, () =>
      claims!.claimText(value, () => owner.createTextNode(value)),
    )
  } catch (error) {
    // A strict mismatch or an issue handler can abort before the owner
    // registers cleanup. Leave any nodes moved by user code alone.
    if (start !== marker && start.parentNode === parent) tryRollback(removeFreshNode, start)
    if (extra)
      for (const node of extra) if (node.parentNode === parent) tryRollback(removeFreshNode, node)
    throw error
  }
}

/** @internal A direct read of scalar state cannot own a child component or a list.
 * Keep the original marker so all other template paths and server ranges stay valid. */
export function __fictInsertScalar(
  parent: ParentNode & Node,
  read: () => string | number | bigint,
  marker: Node | null,
): void {
  registerRootCleanup(
    marker
      ? mountScalar(parent, read, marker)
      : appendSlot(parent, slot => mountScalar(parent, read, slot)),
  )
}

function mountScalar(
  parent: ParentNode & Node,
  read: () => string | number | bigint,
  marker: Node,
): Cleanup {
  let text: Text | undefined
  trackStart(parent, marker, () => text)
  const release = () => {
    if (!text) return
    const previous = text
    text = undefined
    removeFreshNode(previous)
  }
  createRenderBinding(
    read,
    value => {
      const next = String(value)
      if (text) {
        if (text.data !== next) {
          text.data = next
          syncSelectValue(text)
        }
        return
      }
      if (claims?.hydrating()) {
        const start = takeHydratedInsertStart(marker)
        if (start && claims.active()) {
          text = claimScalar(start, marker, next)
          return
        }
      }
      const host = marker.parentNode
      if (!host) return
      try {
        text = marker.ownerDocument!.createTextNode(next)
        text = insertFreshNode(host, text, marker) as Text
        syncSelectValue(host)
      } catch (error) {
        tryRollback(release, undefined)
        throw error
      }
    },
    undefined,
    true,
  )
  return release
}
