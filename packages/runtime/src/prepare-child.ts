import { claims } from './hydration-claims'
import { currentRoot } from './lifecycle'
import { scopeHost } from './resume-context'

export let preparingOwner: typeof currentRoot | null = null
/** The value is read as an element, so its JSX cannot stay a VNode. */
export let preparingElement: boolean | undefined

/**
 * Read a value that is inserted later: a component prop, or an item next to
 * other content. A render helper called here must leave its JSX a VNode while
 * rendering for or from server output. A template would claim the server nodes
 * at the current position, which can belong to the content before it. Keep that
 * information scoped to this synchronous evaluation and its render owner.
 */
export function prepareChild<T>(read: () => T, element?: boolean): T {
  if (!claims && !scopeHost) return read()
  const previousOwner = preparingOwner
  const previousElement = preparingElement
  preparingOwner = currentRoot
  preparingElement = element
  try {
    return read()
  } finally {
    preparingOwner = previousOwner
    preparingElement = previousElement
  }
}
