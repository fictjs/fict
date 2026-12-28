import type { BaseNode, ComputedNode, ReactiveNode } from './signal'

export interface AsyncErrorTarget {
  asyncFailure?: { error: unknown } | undefined
}

type Target = AsyncErrorTarget | ReactiveNode | undefined

// Registering an async source makes these operations reachable together.
// Synchronous getters called before the first read still provide an error
// target, but have no sets, reader forwarding or rejection state to manage.
export function createAsyncTracking(forward: <T>(node: ComputedNode<T>) => void) {
  return {
    forward,
    track(sub: ReactiveNode | undefined, read: () => unknown) {
      if (sub && (('getter' in sub && sub.getter !== undefined) || 'fn' in sub)) {
        ;(sub.asyncReads ??= new Set()).add(read)
      }
    },
    has(node: BaseNode) {
      return node.asyncReads?.size
    },
    reset(node: ReactiveNode) {
      // Bare subscribers have neither field. Do not add them on reset.
      const target = node as BaseNode
      target.asyncReads?.clear()
      if (target.asyncFailure) target.asyncFailure = undefined
    },
    reject(target: Target, error: unknown) {
      if (target) (target as AsyncErrorTarget).asyncFailure = { error }
    },
    isRejection(target: Target, error: unknown) {
      const failure = (target as AsyncErrorTarget | undefined)?.asyncFailure
      return failure !== undefined && Object.is(failure.error, error)
    },
  }
}
