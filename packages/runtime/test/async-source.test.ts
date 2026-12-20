import { afterEach, describe, expect, it } from 'vitest'
import { __fictCreateAsyncSource } from '../src/async-source'
import { AsyncDisposedError, AsyncState, isAsyncPending } from '../src/async-state'
import { cleanupGaps, type CleanupList } from '../src/cleanup-list'
import { createEffect } from '../src/effect'
import {
  createRoot,
  getCurrentRoot,
  onCleanup,
  registerSuspenseHandler,
  withRootContext,
} from '../src/lifecycle'
import {
  __resetReactiveState,
  flush,
  getActiveSub,
  isAsyncRejection,
  untrack,
  withAsyncErrorScope,
  type ReactiveNode,
} from '../src/signal'

const disposers: (() => void)[] = []
afterEach(() => {
  while (disposers.length) disposers.pop()!()
  __resetReactiveState()
})

describe('async graph sources for query policies', () => {
  it('relocates live leases without a side index and honors their original handles', () => {
    const source = __fictCreateAsyncSource<void>()
    disposers.push(source.dispose)
    const released: number[] = []
    const owner = createRoot(() => {
      const stops = Array.from({ length: 64 }, (_, index) =>
        source.ownCleanup!(() => {
          released.push(index)
        }),
      )
      const stack: CleanupList = getCurrentRoot()!.cleanups
      return { stops, stack }
    })
    disposers.push(owner.dispose)
    const { stack, stops } = owner.value
    for (const stop of stops.slice(0, 32)) stop()
    expect(stack).toHaveLength(32)
    expect(stack[cleanupGaps]).toBeUndefined()
    stops[55]!()
    stops[55]!()
    owner.dispose()
    for (const stop of stops) stop()
    const keys = stops.map((_, index) => index)
    expect(released).toEqual([
      ...keys.slice(0, 32),
      55,
      ...keys
        .slice(32)
        .reverse()
        .filter(i => i !== 55),
    ])
  })

  it('detaches completed leases without reordering pending disposal', () => {
    const source = __fictCreateAsyncSource<void>()
    disposers.push(source.dispose)
    const events: number[] = []
    const owner = createRoot(() => {
      const root = getCurrentRoot()!
      onCleanup(() => {
        events.push(-1)
      })
      const leases = Array.from({ length: 64 }, (_, id) =>
        source.ownCleanup!(() => {
          events.push(id)
        }),
      )
      onCleanup(() => {
        events.push(-2)
      })
      return { leases, root }
    })
    disposers.push(owner.dispose)
    const { leases, root } = owner.value
    for (const stop of leases.slice(2)) stop()
    expect(root.cleanups.length).toBeLessThan(9)
    expect(events).toEqual(Array.from({ length: 62 }, (_, i) => i + 2))
    owner.dispose()
    for (const stop of leases) stop()
    expect(events.slice(62)).toEqual([-2, 1, 0, -1])
  })

  it('revokes leases before a throwing release or immediate registration on a terminal root', () => {
    const source = __fictCreateAsyncSource<void>()
    disposers.push(source.dispose)
    let executions = 0
    let recursive!: () => void
    const owner = createRoot(() => ({
      root: getCurrentRoot()!,
      finish: source.ownCleanup!(() => {
        executions++
        recursive()
        throw new Error('release')
      }),
    }))
    recursive = owner.value.finish
    expect(owner.value.finish).toThrow('release')
    expect(owner.value.root.cleanups).toHaveLength(0)
    owner.dispose()
    const finish = withRootContext(owner.value.root, () =>
      source.ownCleanup!(() => {
        executions++
      }),
    )
    finish()
    expect(executions).toBe(2)
    expect(owner.value.root.cleanups).toHaveLength(0)
  })

  it('ties untracked leases to the enclosing effect and isolates child roots', () => {
    const source = __fictCreateAsyncSource<void>()
    disposers.push(source.dispose)
    const events: string[] = []
    let child!: { dispose: () => void }
    const owner = createRoot(() =>
      createEffect(() => {
        child = createRoot(() =>
          source.ownCleanup!(() => {
            events.push('child')
          }),
        )
        untrack(() =>
          source.ownCleanup!(() => {
            events.push('effect')
          }),
        )
      }),
    )
    disposers.push(owner.dispose, child.dispose)
    owner.value()
    expect(events).toEqual(['effect'])
    child.dispose()
    expect(events).toEqual(['effect', 'child'])
  })

  it('classifies an untracked first read and clears the rejection before scope reuse', () => {
    const source = __fictCreateAsyncSource<number>()
    disposers.push(source.dispose)
    const token = new AsyncState().begin()
    source.reject(source.begin(), token)
    const scope = {}
    let caught: unknown
    try {
      withAsyncErrorScope(scope, () => untrack(source.read))
    } catch (error) {
      caught = error
    }
    expect(caught).toBe(token)
    expect(isAsyncRejection(token, scope)).toBe(true)
    __resetReactiveState()
    expect(isAsyncRejection(token, scope)).toBe(true)
    try {
      withAsyncErrorScope(scope, () => {
        throw token
      })
    } catch (error) {
      expect(isAsyncPending(error)).toBe(true)
      expect(isAsyncRejection(error, scope)).toBe(false)
    }
  })

  it('publishes readiness and values through one computed node', () => {
    const source = __fictCreateAsyncSource<number>()
    disposers.push(source.dispose)
    const generation = source.begin()
    const values: number[] = []
    let consumer!: ReactiveNode
    const owner = createRoot(() => {
      registerSuspenseHandler(token => isAsyncPending(token))
      createEffect(() => {
        consumer = getActiveSub()!
        values.push(source.read())
      })
    })
    disposers.push(owner.dispose)
    expect(consumer.deps?.nextDep).toBeUndefined()
    const node = consumer.deps!.dep
    expect('getter' in node).toBe(true)
    expect(node.deps).toBeUndefined()
    source.resolve(generation, 3)
    flush()
    expect(values).toEqual([3])
    expect(consumer.deps?.dep).toBe(node)
  })

  it('supports cache reset without retaining a superseded value or accepting stale work', () => {
    const source = __fictCreateAsyncSource<number>()
    disposers.push(source.dispose)
    const first = source.begin()
    expect(source.resolve(first, 1)).toBe(true)
    const second = source.begin(false)
    expect(source.state()).toMatchObject({ status: 'pending', hasValue: false, value: undefined })
    expect(source.resolve(first, 9)).toBe(false)
    expect(source.reject(second, undefined)).toBe(true)
    expect(source.state()).toMatchObject({ status: 'errored', hasValue: false, error: undefined })
    const third = source.begin()
    source.resolve(third, 2)
    expect(source.read()).toBe(2)
  })

  it('keeps cache ownership separate from readers and wakes disposed waiters', async () => {
    let source!: ReturnType<typeof __fictCreateAsyncSource<string>>
    const owner = createRoot(() => {
      source = __fictCreateAsyncSource<string>()
      source.begin()
    })
    const token = source.peek().pending!
    owner.dispose()
    expect(source.peek().status).toBe('pending')
    source.dispose()
    await token
    expect(source.peek().status).toBe('disposed')
    expect(() => source.read()).toThrow(AsyncDisposedError)
    expect(() => source.begin()).toThrow(AsyncDisposedError)
    expect(source.resolve(1, 'late')).toBe(false)
  })
})
