import { isReactive, reactive } from './binding'
import { Fragment } from './jsx'
import type { RootContext } from './lifecycle'
import { unwrapProps } from './props'
import { tryRollback } from './rollback'
import type { BaseProps, FictNode } from './types'

export function rollbackBoundaryAttempt(root: RootContext, dispose: () => void): void {
  root.rollingBack = true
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
