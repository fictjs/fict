import { __fictInsertTemplate } from './compiled-children'
import { createRenderBinding } from './effect'
import { claims } from './hydration-claims'
import { registerRootCleanup } from './lifecycle'
import { insertFreshNode, removeFreshNode, trackStart } from './node-ops'
import { tryRollback } from './rollback'
import { syncSelectValue } from './select-value'

/** @internal A direct read of scalar state cannot own a child component or a list.
 * Keep the original marker so all other template paths and server ranges stay valid. */
export function __fictInsertScalar(
  parent: ParentNode & Node,
  read: () => string | number | bigint,
  marker: Node,
): void {
  if (claims?.hydrating()) {
    __fictInsertTemplate(parent, read, marker)
    return
  }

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
  registerRootCleanup(release)
}
