import { isReactive, reactive } from './binding'
import { Fragment } from './jsx'
import type { RootContext } from './lifecycle'
import { unwrapProps } from './props'
import { reportRollbackFailure, tryRollback } from './rollback'
import type { BaseProps, FictNode } from './types'

export function rollbackBoundaryAttempt(root: RootContext, dispose: () => void): void {
  // Do not let a secondary cleanup start another fallback before the original
  // error reaches the boundary. Local handlers still run first. destroyRoot
  // clears this last-resort handler along with the failed attempt.
  if (!root.destroyed && !root.destroying) {
    ;(root.errorHandlers ??= []).unshift((error, info) => {
      if (info?.source !== 'cleanup') return false
      reportRollbackFailure('[fict] Failed to clean up a rejected boundary.', error)
      return true
    })
  }
  tryRollback(dispose, undefined)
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
