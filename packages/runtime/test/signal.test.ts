import { describe, it, expect } from 'vitest'

import {
  batch,
  createEffect,
  createMemo,
  createRoot,
  createSuspenseToken,
  onCleanup,
  render,
} from '../src/index'
import { createRenderEffect, createSelector, createSignal } from '../src/advanced'
import {
  getCurrentRoot,
  registerErrorHandler,
  registerSuspenseHandler,
  type RootContext,
} from '../src/lifecycle'
import {
  __resetReactiveState,
  batch as rawBatch,
  computed as rawComputed,
  createReactiveSystem,
  createScopeNode,
  effect as rawEffect,
  effectScope as rawEffectScope,
  effectWithCleanup as rawEffectWithCleanup,
  getActiveSub,
  ReactiveFlags,
  signal as rawSignal,
} from '../src/signal'

const tick = () =>
  new Promise<void>(resolve =>
    typeof queueMicrotask === 'function'
      ? queueMicrotask(resolve)
      : Promise.resolve().then(resolve),
  )

describe('signal runtime robustness', () => {
  it('keeps the prior object snapshot through each large cleanup pass', () => {
    const sources = Array.from({ length: 2048 }, () => createSignal({ value: 0 }))
    const history: number[][] = []
    const stop = createEffect(() => {
      for (const source of sources) source()
      return () => {
        history.push(sources.map(source => source().value))
      }
    })
    try {
      for (const value of [1, 2]) {
        batch(() => {
          for (const source of sources) source({ value })
        })
        expect(history[value - 1]).toEqual(sources.map(() => value - 1))
      }
    } finally {
      stop()
    }
    expect(history[2]).toEqual(sources.map(() => 2))
  })

  it('resumes deferred siblings in order across a deep chain of final children', () => {
    const { Mutable, Watching } = ReactiveFlags
    const expected: ReturnType<typeof createScopeNode>[] = []
    const seen: unknown[] = []
    const graph = createReactiveSystem({
      update: () => true,
      notify: node => seen.push(node),
      unwatched() {},
    })
    const add = (parent: ReturnType<typeof createScopeNode>, flags: number) => {
      const child = createScopeNode()
      child.flags = flags
      graph.link(parent, child, 1)
      return child
    }
    const top = createScopeNode()
    const first = add(top, Mutable)
    const last = add(top, Watching)
    let current = add(first, Mutable)
    const penultimate = add(first, Watching)
    for (let i = 0; i < 4096; i++) {
      expected.push(add(current, Watching))
      current = add(current, Mutable)
    }
    expected.push(add(current, Watching), penultimate, last)
    graph.propagate(top.subs!)
    expect(seen.length).toBe(expected.length)
    expect(seen.every((node, i) => node === expected[i])).toBe(true)
  })

  it('checks later inputs when an inner memo loses a subscriber during validation', () => {
    const source = createSignal(0)
    const other = createSignal(0)
    const seen: number[][] = []
    const owner = createRoot(() => {
      let stop: () => void
      const child = createMemo(() => {
        const next = source()
        if (next === 2) stop()
        return next
      })
      const middle = createMemo(() => child())
      const parity = createMemo(() => middle() % 2)
      createEffect(() => {
        seen.push([parity(), other()])
      })
      createEffect(() => {
        parity()
      })
      stop = createEffect(() => {
        middle()
      })
    })

    batch(() => {
      source(2)
      other(1)
    })
    batch(() => source(3))
    owner.dispose()
    expect(seen).toEqual([
      [0, 0],
      [0, 1],
      [1, 1],
    ])
  })

  it.each(['adds', 'replaces'])('keeps later inputs when an update %s a subscriber', mode => {
    const { Mutable, Dirty, Pending, Watching } = ReactiveFlags
    const input = createScopeNode()
    const memo = createScopeNode()
    const owner = createScopeNode()
    const extra = createScopeNode()
    const other = createScopeNode()
    input.flags = Mutable | Dirty
    memo.flags = Mutable | Pending
    owner.flags = Watching | Pending
    extra.flags = Watching
    other.flags = Mutable | Dirty
    const graph = createReactiveSystem({
      update(node) {
        if (node === input) {
          if (mode === 'replaces') graph.unlink(owner.deps!)
          graph.link(memo, extra, 1)
        }
        return node !== memo
      },
      notify() {},
      unwatched() {},
    })
    graph.link(input, memo, 1)
    graph.link(memo, owner, 1)
    graph.link(other, owner, 1)
    expect(graph.checkDirty(owner.deps!, owner)).toBe(true)
    expect(memo.subs!.prevSub).toBe(extra.deps)
  })

  it.each(['signal', 'memo'])(
    'notifies the surviving reader when the first one stops during %s validation',
    kind => {
      const seen: number[] = []
      let stop: () => void
      let writing = false
      const source = rawSignal(0, {
        equals(previous, next) {
          if (kind === 'signal' && !writing) stop()
          return previous === next
        },
      })
      const read =
        kind === 'signal'
          ? source
          : rawComputed(() => {
              const value = source()
              if (value === 1) stop()
              return value
            })
      stop = rawEffect(() => {
        read()
      })
      const stopLast = rawEffect(() => {
        seen.push(read())
      })
      rawBatch(() => {
        writing = true
        source(1)
        writing = false
      })
      rawBatch(() => source(2))
      stop()
      stopLast()
      expect(seen).toEqual([0, 1, 2])
    },
  )

  it('switches live subscribers from direct signals to a newly created memo chain', () => {
    const first = createSignal(1)
    const second = createSignal(10)
    const last = createSignal(100)
    const seen: number[] = []
    let read = () => second()
    const owner = createRoot(() => {
      createEffect(() => {
        seen.push(first() + read() + last())
      })
    })
    batch(() => last(200))
    batch(() => {
      first(2)
      first(1)
      second(20)
    })
    const derived = createRoot(() => {
      const half = createMemo(() => Math.floor(second() / 2))
      read = createMemo(() => half() * 10)
    })
    batch(() => first(2))
    batch(() => second(21))
    batch(() => second(22))
    batch(() => {
      second(23)
      last(300)
    })
    owner.dispose()
    derived.dispose()
    expect(seen).toEqual([111, 211, 221, 302, 312, 412])
  })

  it('rewinds the tracking cursor when a one-shot child exits before the old tail', () => {
    const source = rawSignal(0)
    const last = rawSignal(0)
    const cursors: boolean[] = []
    const seen: number[] = []
    const stop = rawEffect(() => {
      if (source()) {
        const owner = getActiveSub()!
        const previous = owner.depsTail
        createRenderEffect(() => {})
        cursors.push(owner.depsTail === previous)
      }
      seen.push(last())
    })
    rawBatch(() => source(1))
    rawBatch(() => last(2))
    stop()
    expect(cursors).toEqual([true, true])
    expect(seen).toEqual([0, 0, 2])
  })

  it('does not retain unread dependencies when a rerun stops the previous last child', () => {
    const source = rawSignal(0)
    const stale = rawSignal(0)
    let stopChild: () => void
    const seen: number[] = []
    const stop = rawEffect(() => {
      const version = source()
      seen.push(version)
      if (version === 0) {
        stale()
        stopChild = rawEffect(() => {})
      } else stopChild()
    })
    rawBatch(() => source(1))
    rawBatch(() => stale(1))
    rawBatch(() => source(2))
    stop()
    expect(seen).toEqual([0, 1, 2])
  })

  it('keeps subscriber order and tail intact when unlinking from either end or the middle', () => {
    const source = createScopeNode()
    const a = createScopeNode()
    const b = createScopeNode()
    const c = createScopeNode()
    const d = createScopeNode()
    const unwatched: unknown[] = []
    const graph = createReactiveSystem({
      update: () => false,
      notify: () => {},
      unwatched: node => unwatched.push(node),
    })
    const check = (...expected: (typeof a)[]) => {
      let edge = source.subs
      let previous = expected[expected.length - 1]?.deps
      for (const reader of expected) {
        expect(edge).toBe(reader.deps)
        expect(edge!.prevSub).toBe(previous)
        previous = edge
        edge = edge!.nextSub
      }
      expect(edge).toBeUndefined()
    }

    graph.link(source, a, 1)
    graph.link(source, a, 1)
    check(a)
    for (const reader of [b, c, d]) graph.link(source, reader, 1)
    check(a, b, c, d)
    graph.unlink(b.deps!)
    check(a, c, d)
    graph.unlink(a.deps!)
    check(c, d)
    graph.unlink(d.deps!)
    check(c)
    graph.link(source, b, 2)
    check(c, b)
    graph.unlink(c.deps!)
    check(b)
    expect(unwatched).toEqual([])
    graph.unlink(b.deps!)
    check()
    expect(unwatched).toEqual([source])
  })

  it('grows and shrinks both axes of an initially isolated link', () => {
    const a = createScopeNode()
    const b = createScopeNode()
    const x = createScopeNode()
    const y = createScopeNode()
    const graph = createReactiveSystem({
      update: () => false,
      notify: () => {},
      unwatched: () => {},
    })
    graph.link(a, x, 1)
    const first = x.deps!
    graph.link(a, y, 1)
    graph.link(b, x, 1)
    expect(first.nextSub).toBe(y.deps)
    expect(first.nextDep).toBe(b.subs)
    graph.unlink(b.subs!)
    graph.unlink(y.deps!)
    expect(first.nextSub).toBeUndefined()
    expect(first.nextDep).toBeUndefined()
    expect(first.prevSub).toBe(first)
    expect(x.depsTail).toBe(first)

    // A new tracking pass visits b before the old first dependency.
    x.depsTail = undefined
    graph.link(b, x, 2)
    graph.link(a, x, 2)
    expect(first.prevDep).toBe(b.subs)
    expect(x.depsTail).toBe(first)
    graph.unlink(first)
    expect(a.subs).toBeUndefined()
    expect(x.depsTail).toBe(b.subs)
    expect(b.subs!.nextDep).toBeUndefined()
  })

  it('checks a memo chain across single and shared subscriptions', () => {
    const source = rawSignal(0)
    const parity = rawComputed(() => source() % 2)
    const label = rawComputed(() => String(parity()))
    const seen: string[] = []
    const watch = (id: string) =>
      rawEffect(() => {
        seen.push(id + label())
      })

    const stopA = watch('a')
    rawBatch(() => source(2))
    const stopB = watch('b')
    const stopC = watch('c')
    rawBatch(() => source(3))
    stopA()
    stopC()
    rawBatch(() => source(5))
    rawBatch(() => source(6))
    stopB()
    rawBatch(() => source(7))
    expect(seen).toEqual(['a0', 'b0', 'c0', 'a1', 'b1', 'c1', 'b0'])
  })

  it('passes the last accepted value to the computed getter in its creation root', () => {
    const source = createSignal(2)
    const seen: unknown[] = []
    const owner = createRoot(() => {
      const root = getCurrentRoot()
      return rawComputed<number>(
        function (previous) {
          seen.push([previous, arguments.length, getCurrentRoot() === root])
          return source()
        },
        { equals: (a, b) => Math.floor(a) === Math.floor(b) },
      )
    })
    const caller = createRoot(() => {
      const root = getCurrentRoot()
      expect(owner.value()).toBe(2)
      source(2.5)
      expect(owner.value()).toBe(2)
      source(3)
      expect(owner.value()).toBe(3)
      expect(getCurrentRoot()).toBe(root)
    })
    expect(seen).toEqual([
      [undefined, 1, true],
      [2, 1, true],
      [2, 1, true],
    ])
    caller.dispose()
    owner.dispose()
  })

  it('reruns owned and rootless effects with their exact creation root', () => {
    const ownedSource = createSignal(0)
    const rootlessSource = createSignal(0)
    const ownedRuns: Array<RootContext | undefined> = []
    const rootlessRuns: Array<RootContext | undefined> = []
    let ownerRoot: RootContext | undefined
    let foreignRoot: RootContext | undefined

    const owner = createRoot(() => {
      ownerRoot = getCurrentRoot()
      createEffect(() => {
        ownedSource()
        ownedRuns.push(getCurrentRoot())
      })
    })
    const stopRootless = createEffect(() => {
      rootlessSource()
      rootlessRuns.push(getCurrentRoot())
    })

    const foreign = createRoot(() => {
      foreignRoot = getCurrentRoot()
      batch(() => {
        ownedSource(1)
        rootlessSource(1)
      })
    })

    expect(foreignRoot).not.toBe(ownerRoot)
    expect(ownedRuns).toEqual([ownerRoot, ownerRoot])
    expect(rootlessRuns).toEqual([undefined, undefined])

    stopRootless()
    foreign.dispose()
    owner.dispose()
  })

  it('does not route rootless cleanup errors through an ambient root', () => {
    const error = new Error('rootless cleanup failed')
    let handled = 0
    let caught: unknown
    const stop = createEffect(() => () => {
      throw error
    })

    const foreign = createRoot(() => {
      registerErrorHandler(() => {
        handled++
        return true
      })
      try {
        stop()
      } catch (err) {
        caught = err
      }
    })

    expect(handled).toBe(0)
    expect(caught).toBe(error)
    foreign.dispose()
  })

  it('runs pending dependency error handlers in the effect owner root', () => {
    const source = createSignal(false)
    const error = new Error('memo update failed')
    let ownerRoot: RootContext | undefined
    let handlerRoot: RootContext | undefined

    const owner = createRoot(() => {
      ownerRoot = getCurrentRoot()
      registerErrorHandler(err => {
        expect(err).toBe(error)
        handlerRoot = getCurrentRoot()
        return true
      })
      const derived = createMemo(() => {
        if (source()) throw error
        return 0
      })
      createEffect(() => {
        derived()
      })
    })

    const foreign = createRoot(() => {
      batch(() => source(true))
    })

    expect(handlerRoot).toBe(ownerRoot)
    foreign.dispose()
    owner.dispose()
  })

  it('does not route rootless suspension through an ambient root', () => {
    const source = createSignal(false)
    const { token, resolve } = createSuspenseToken()
    let handled = 0
    let caught: unknown
    const stop = createEffect(() => {
      if (source()) throw token
    })

    const foreign = createRoot(() => {
      registerSuspenseHandler(() => {
        handled++
        return true
      })
      try {
        batch(() => source(true))
      } catch (err) {
        caught = err
      }
    })

    expect(handled).toBe(0)
    expect(caught).toBe(token)

    stop()
    resolve()
    foreign.dispose()
  })

  for (const [name, create] of [
    ['createEffect', createEffect],
    ['createRenderEffect', createRenderEffect],
  ] as const) {
    it(`${name} cleanup can dispose its own effect without recursion`, () => {
      let cleanupRuns = 0
      let stop = () => {}
      const root = createRoot(() => {
        stop = create(() => {
          return () => {
            cleanupRuns++
            stop()
          }
        })
      })

      expect(() => stop()).not.toThrow()
      expect(cleanupRuns).toBe(1)
      expect(() => stop()).not.toThrow()

      root.dispose()
      expect(cleanupRuns).toBe(1)
    })

    it(`${name} drains registered cleanup when initial execution fails`, () => {
      const error = new Error('initial effect failed')
      let cleanupRuns = 0

      expect(() =>
        create(() => {
          onCleanup(() => {
            cleanupRuns++
          })
          throw error
        }),
      ).toThrow(error)
      expect(cleanupRuns).toBe(1)
    })

    it(`${name} does not rerun after its cleanup disposes the effect`, async () => {
      const value = createSignal(0)
      let effectRuns = 0
      let cleanupRuns = 0
      let stop = () => {}

      stop = create(() => {
        value()
        effectRuns++
        onCleanup(() => {
          cleanupRuns++
          stop()
        })
      })

      value(1)
      await tick()
      expect(effectRuns).toBe(1)
      expect(cleanupRuns).toBe(1)

      value(2)
      await tick()
      expect(effectRuns).toBe(1)
      expect(cleanupRuns).toBe(1)
    })

    it(`${name} drains in-flight cleanup and dependencies when the effect stops itself`, async () => {
      const trigger = createSignal(0)
      const tail = createSignal(0)
      let effectRuns = 0
      let cleanupRuns = 0
      let stop = () => {}

      stop = create(() => {
        const current = trigger()
        effectRuns++
        if (current === 1) {
          onCleanup(() => {
            cleanupRuns++
          })
          stop()
          tail()
        }
      })

      trigger(1)
      await tick()
      expect(effectRuns).toBe(2)
      expect(cleanupRuns).toBe(1)

      tail(1)
      trigger(2)
      await tick()
      expect(effectRuns).toBe(2)
      expect(cleanupRuns).toBe(1)
    })

    it(`${name} stays disposed when it was queued before stop`, async () => {
      const value = createSignal(0)
      let effectRuns = 0
      let cleanupRuns = 0

      const stop = create(() => {
        value()
        effectRuns++
        onCleanup(() => {
          cleanupRuns++
        })
      })

      value(1)
      stop()
      expect(cleanupRuns).toBe(1)

      await tick()
      expect(effectRuns).toBe(1)

      value(2)
      await tick()
      expect(effectRuns).toBe(1)
      expect(cleanupRuns).toBe(1)
    })

    it(`${name} stays disposed when memo validation stops the pending effect`, async () => {
      const source = createSignal(0)
      let effectRuns = 0
      let stop = () => {}
      const stable = createMemo(() => {
        const current = source()
        if (current === 1) stop()
        return 0
      })

      stop = create(() => {
        stable()
        effectRuns++
      })

      source(1)
      await tick()
      expect(effectRuns).toBe(1)

      source(2)
      await tick()
      expect(effectRuns).toBe(1)
    })

    it(`${name} drains cleanup registered before a handled error disposes its owner`, async () => {
      const value = createSignal(0)
      const error = new Error('effect failed')
      let effectRuns = 0
      let cleanupRuns = 0
      let disposeOwner = () => {}

      const root = createRoot(() => {
        registerErrorHandler(caught => {
          expect(caught).toBe(error)
          disposeOwner()
          return true
        })
        create(() => {
          const current = value()
          effectRuns++
          if (current === 1) {
            onCleanup(() => {
              cleanupRuns++
            })
            throw error
          }
        })
      })
      disposeOwner = root.dispose

      value(1)
      await tick()
      expect(effectRuns).toBe(2)
      expect(cleanupRuns).toBe(1)

      value(2)
      await tick()
      expect(effectRuns).toBe(2)
      expect(cleanupRuns).toBe(1)
    })
  }

  it('scopes onCleanup callbacks to render effect reruns and disposal', async () => {
    const value = createSignal(0)
    const order: string[] = []

    const dispose = createRenderEffect(() => {
      const current = value()
      onCleanup(() => order.push(`registered-${current}`))
      return () => order.push(`returned-${current}`)
    })

    value(1)
    await tick()
    expect(order).toEqual(['returned-0', 'registered-0'])

    dispose()
    expect(order).toEqual(['returned-0', 'registered-0', 'returned-1', 'registered-1'])
  })

  it('coalesces batched writes across chained memos and effects', () => {
    const sourceA = createSignal(0)
    const sourceB = createSignal(0)
    const runs = { a: 0, b: 0, c: 0 }

    const a = createMemo(() => {
      runs.a++
      return sourceA() + sourceB()
    })
    const b = createMemo(() => {
      runs.b++
      return a() * 2
    })
    const c = createMemo(() => {
      runs.c++
      return b() - sourceA()
    })

    const seen: number[] = []
    createEffect(() => {
      seen.push(c())
    })

    expect(seen).toEqual([0])
    expect(runs).toEqual({ a: 1, b: 1, c: 1 })

    batch(() => {
      sourceA(1)
      sourceB(2)
      expect(seen).toEqual([0])
      sourceA(3)
      sourceB(4)
      expect(seen).toEqual([0])
    })

    expect(seen).toEqual([0, 11])
    expect(runs).toEqual({ a: 2, b: 2, c: 2 })
  })

  it('runs stacked cleanups in last-in-first-out order', async () => {
    const value = createSignal(0)
    const order: string[] = []

    const dispose = createEffect(() => {
      const current = value()
      onCleanup(() => order.push(`late-${current}`))
      onCleanup(() => order.push(`early-${current}`))
    })

    value(1)
    await tick()
    value(2)
    await tick()
    dispose()

    expect(order).toEqual(['early-0', 'late-0', 'early-1', 'late-1', 'early-2', 'late-2'])
  })

  it('keeps computed values stable during cleanup', async () => {
    const count = createSignal(0)
    const doubled = createMemo(() => count() * 2)
    const seen: number[] = []

    const dispose = createEffect(() => {
      doubled()
      onCleanup(() => {
        // Cleanup should observe the previous computed value, not the new pending one.
        seen.push(doubled())
      })
    })

    count(1)
    await tick()
    count(2)
    await tick()
    dispose()

    expect(seen).toEqual([0, 2, 4])
  })

  it('keeps the previous computed snapshot when cleanup disposes its root', async () => {
    const count = createSignal(0)
    const seen: number[] = []
    let disposeOwner = () => {}

    const owner = createRoot(() => {
      const value = createMemo(() => count())
      createEffect(() => {
        value()
        onCleanup(() => {
          disposeOwner()
          seen.push(value())
        })
      })
    })
    disposeOwner = owner.dispose

    count(1)
    await tick()

    expect(seen).toEqual([0])
    owner.dispose()
  })

  it('does not run cleanup when memo value is unchanged', async () => {
    const count = createSignal(0)
    const stepped = createMemo(() => Math.floor(count() / 2))
    const cleanups: number[] = []

    createEffect(() => {
      const current = stepped()
      onCleanup(() => cleanups.push(current))
    })

    count(1)
    await tick()
    expect(cleanups).toEqual([])

    count(2)
    await tick()
    expect(cleanups).toEqual([0])
  })

  it('handles updates triggered inside effects', async () => {
    const signal1 = createSignal(0)
    const signal2 = createSignal(0)
    const logs: string[] = []

    createEffect(() => {
      const val = signal1()
      logs.push(`effect1: ${val}`)
      if (val === 1) {
        signal2(10)
      }
    })

    createEffect(() => {
      logs.push(`effect2: ${signal2()}`)
    })

    // Initial run: both effects execute
    expect(logs).toEqual(['effect1: 0', 'effect2: 0'])

    // Update signal1 to 1
    signal1(1)

    // Before microtask: no effects have run yet
    expect(logs).toEqual(['effect1: 0', 'effect2: 0'])

    // First microtask: effect1 runs and triggers signal2 update
    await tick()
    expect(logs).toContain('effect1: 1')

    // Second microtask: effect2 runs with updated signal2 value
    await tick()
    expect(logs).toContain('effect2: 10')

    // Verify complete execution order
    expect(logs).toEqual(['effect1: 0', 'effect2: 0', 'effect1: 1', 'effect2: 10'])
  })

  it('handles mixed batch and microtask updates', async () => {
    const signal1 = createSignal(0)
    const signal2 = createSignal(0)
    let runs = 0

    createEffect(() => {
      signal1()
      signal2()
      runs++
    })

    // Initial run
    expect(runs).toBe(1)

    // Schedule microtask with signal1
    signal1(1)

    // Immediately batch signal2 (should flush synchronously)
    batch(() => {
      signal2(2)
    })

    // After batch: both signals updated, effect ran once more
    expect(runs).toBe(2)

    // Wait for microtask
    await tick()

    // Microtask should find queue empty, no additional runs
    expect(runs).toBe(2)
  })

  it('coalesces multiple synchronous updates in microtask', async () => {
    const count = createSignal(0)
    let effectRuns = 0

    createEffect(() => {
      count()
      effectRuns++
    })

    // Initial run
    expect(effectRuns).toBe(1)

    // Multiple synchronous updates
    count(1)
    count(2)
    count(3)

    // Before microtask: no new runs
    expect(effectRuns).toBe(1)

    // After microtask: only one batched run
    await tick()
    expect(effectRuns).toBe(2)
  })

  it('flushes pending updates even when batch throws', () => {
    const count = createSignal(0)
    const seen: number[] = []
    createEffect(() => {
      seen.push(count())
    })

    expect(seen).toEqual([0])

    expect(() =>
      batch(() => {
        count(1)
        throw new Error('boom')
      }),
    ).toThrow('boom')

    expect(seen).toEqual([0, 1])
  })

  it.each([undefined, null, false, 0, ''])('preserves a falsy batch exception: %s', thrown => {
    let didCatch = false
    let caught: unknown = Symbol('not caught')

    try {
      batch(() => {
        throw thrown
      })
    } catch (error) {
      didCatch = true
      caught = error
    }

    expect(didCatch).toBe(true)
    expect(caught).toBe(thrown)
  })

  it('keeps a thrown undefined when the final batch flush also fails', () => {
    const value = createSignal(0)
    const flushError = new Error('flush failed')
    const stop = createEffect(() => {
      if (value() === 1) throw flushError
    })
    let didCatch = false
    let caught: unknown = Symbol('not caught')

    try {
      batch(() => {
        value(1)
        throw undefined
      })
    } catch (error) {
      didCatch = true
      caught = error
    }

    expect(didCatch).toBe(true)
    expect(caught).toBeUndefined()
    stop()
  })

  it('preserves undefined thrown by a final batch flush', () => {
    const value = createSignal(0)
    const stop = createEffect(() => {
      if (value() === 1) throw undefined
    })
    let didCatch = false
    let caught: unknown = Symbol('not caught')

    try {
      batch(() => {
        value(1)
      })
    } catch (error) {
      didCatch = true
      caught = error
    }

    expect(didCatch).toBe(true)
    expect(caught).toBeUndefined()
    stop()
  })

  it('preserves thrown undefined through nested batches', () => {
    let didCatch = false
    let caught: unknown = Symbol('not caught')

    try {
      batch(() =>
        batch(() => {
          throw undefined
        }),
      )
    } catch (error) {
      didCatch = true
      caught = error
    }

    expect(didCatch).toBe(true)
    expect(caught).toBeUndefined()
  })

  it('cleans up selector effects with the owning root', async () => {
    const selected = createSignal(1)
    let select: ((key: number) => boolean) | undefined
    const container = document.createElement('div')
    document.body.appendChild(container)

    const dispose = render(() => {
      select = createSelector(() => selected())
      // Prime selector entries
      select!(1)
      select!(2)
      return document.createTextNode('')
    }, container)

    expect(select!(1)).toBe(true)
    expect(select!(2)).toBe(false)

    dispose()
    selected(2)
    await tick()

    // Selector should no longer respond after disposal
    expect(select!(1)).toBe(true)
    expect(select!(2)).toBe(false)

    container.remove()
  })

  it('updates every registered key with a custom selector equality', async () => {
    const selected = createSignal('A')
    let select: ((key: string) => boolean) | undefined
    const owner = createRoot(() => {
      select = createSelector(
        () => selected(),
        (left, right) => left.toLowerCase() === right.toLowerCase(),
      )
    })

    expect(select!('a')).toBe(true)
    expect(select!('b')).toBe(false)

    selected('B')
    await tick()

    expect(select!('a')).toBe(false)
    expect(select!('b')).toBe(true)
    owner.dispose()
  })

  it('keeps a shared selector observer alive until its last root is disposed', async () => {
    const selected = createSignal('a')
    let select: ((key: string) => boolean) | undefined
    const selectorOwner = createRoot(() => {
      select = createSelector(() => selected())
    })
    let firstValue = false
    let secondValue = false
    let secondRuns = 0

    const firstOwner = createRoot(() => {
      createEffect(() => {
        firstValue = select!('a')
      })
    })
    const secondOwner = createRoot(() => {
      createEffect(() => {
        secondRuns++
        secondValue = select!('a')
      })
    })

    expect(firstValue).toBe(true)
    expect(secondValue).toBe(true)
    expect(secondRuns).toBe(1)

    firstOwner.dispose()
    selected('b')
    await tick()

    expect(secondValue).toBe(false)
    expect(secondRuns).toBe(2)

    secondOwner.dispose()
    selectorOwner.dispose()
  })

  it.each([false, true])('keeps low-level effects in their initial root (cleanup: %s)', cleanup => {
    const source = rawSignal(0)
    const calls: Array<[RootContext | undefined, number]> = []
    const run = () => {
      calls.push([getCurrentRoot(), source()])
    }
    const owner = createRoot(() => {
      const root = getCurrentRoot()
      const stop = cleanup ? rawEffectWithCleanup(run, run) : rawEffect(run)
      return { root, stop }
    })
    const { root, stop } = owner.value
    try {
      rawBatch(() => source(1))
      stop()
      rawBatch(() => source(2))
      expect(calls).toEqual(
        cleanup
          ? [
              [root, 0],
              [root, 0],
              [root, 1],
            ]
          : [
              [root, 0],
              [root, 1],
            ],
      )
      expect(getCurrentRoot()).toBeUndefined()
    } finally {
      stop()
      owner.dispose()
    }
  })

  it('removes stale dependencies when low-level effects throw during re-run', () => {
    const mode = rawSignal(false)
    const active = rawSignal(0)
    const stale = rawSignal(0)
    let runs = 0
    let shouldThrow = true

    const dispose = rawEffect(() => {
      runs++
      if (mode()) {
        active()
        if (shouldThrow) {
          shouldThrow = false
          throw new Error('boom')
        }
        return
      }
      stale()
    })

    expect(runs).toBe(1)

    expect(() =>
      rawBatch(() => {
        mode(true)
      }),
    ).toThrow('boom')
    expect(runs).toBe(2)

    // Clear queue state left by the thrown flush so we only observe dependency behavior.
    __resetReactiveState()

    rawBatch(() => {
      stale(1)
    })
    expect(runs).toBe(2)

    rawBatch(() => {
      active(1)
    })
    expect(runs).toBe(3)

    dispose()
  })

  it('does not retain dependencies when low-level effect throws on initial run', () => {
    const source = rawSignal(0)
    let runs = 0

    expect(() =>
      rawEffect(() => {
        runs++
        source()
        throw new Error('boom')
      }),
    ).toThrow('boom')
    expect(runs).toBe(1)

    __resetReactiveState()

    expect(() =>
      rawBatch(() => {
        source(1)
      }),
    ).not.toThrow()
    expect(runs).toBe(1)
  })

  it('does not retain dependencies when effectWithCleanup throws on initial run', () => {
    const source = rawSignal(0)
    let runs = 0
    let cleanupRuns = 0

    expect(() =>
      rawEffectWithCleanup(
        () => {
          runs++
          source()
          throw new Error('boom')
        },
        () => {
          cleanupRuns++
        },
      ),
    ).toThrow('boom')
    expect(runs).toBe(1)
    expect(cleanupRuns).toBe(0)

    __resetReactiveState()

    expect(() =>
      rawBatch(() => {
        source(1)
      }),
    ).not.toThrow()
    expect(runs).toBe(1)
    expect(cleanupRuns).toBe(0)
  })

  it('disposes partially created effect scopes when initialization throws', () => {
    const source = rawSignal(0)
    let innerRuns = 0

    expect(() =>
      rawEffectScope(() => {
        rawEffect(() => {
          innerRuns++
          source()
        })
        throw new Error('boom')
      }),
    ).toThrow('boom')
    expect(innerRuns).toBe(1)

    __resetReactiveState()

    expect(() =>
      rawBatch(() => {
        source(1)
      }),
    ).not.toThrow()
    // The inner effect must be disposed with the failed scope.
    expect(innerRuns).toBe(1)
  })

  it.each([false, true])(
    'recovers a caught first memo failure without an extra read (chain: %s)',
    chain => {
      const raw = createSignal('{')
      const seen: string[] = []
      let parses = 0
      const root = createRoot(() => {
        const parsed = createMemo(() => {
          parses++
          return JSON.parse(raw()) as { name: string }
        })
        const select = chain ? createMemo(() => parsed().name) : () => parsed().name
        const label = () => {
          try {
            return select()
          } catch {
            return 'invalid'
          }
        }
        const read = chain ? createMemo(label) : label
        createEffect(() => {
          seen.push(read())
        })
      })
      try {
        batch(() => raw('{"name":"B"}'))
        batch(() => raw('{"name":"C"}'))
        expect(seen).toEqual(['invalid', 'B', 'C'])
      } finally {
        root.dispose()
      }
      batch(() => raw('{"name":"D"}'))
      expect(parses).toBe(3)
    },
  )

  it.each([
    { first: 'imperative', chain: false },
    { first: 'imperative', chain: true },
    { first: 'effect', chain: false },
    { first: 'effect', chain: true },
  ])(
    'shares a memo failure pulled by the first $first read (chain: $chain)',
    ({ first, chain }) => {
      const input = createSignal(1)
      const force = createSignal(0)
      const failure = new Error('invalid')
      const left: unknown[] = []
      const right: unknown[] = []
      let evaluations = 0
      const root = createRoot(() => {
        const value = createMemo(() => {
          evaluations++
          const n = input()
          if (n < 0) throw failure
          return n
        })
        const read = chain ? createMemo(() => value()) : value
        const show = () => {
          try {
            return read()
          } catch (error) {
            return error
          }
        }
        createEffect(() => {
          force()
          left.push(show())
        })
        createEffect(() => {
          right.push(show())
        })
        return show
      })
      try {
        batch(() => {
          if (first === 'effect') force(1)
          input(-1)
          if (first === 'imperative') expect(root.value()).toBe(failure)
        })
        expect(left).toEqual([1, failure])
        expect(right).toEqual(left)
        batch(() => input(1))
        expect(left).toEqual([1, failure, 1])
        expect(right).toEqual(left)
        expect(evaluations).toBe(3)
      } finally {
        root.dispose()
      }
    },
  )

  it('releases failed memo dependencies when the consumer switches away', () => {
    const enabled = createSignal(true)
    const input = createSignal(0)
    let attempts = 0
    const scope = createRoot(() => {
      const read = createMemo(() => {
        attempts++
        const n = input()
        if (!n) throw undefined
        return n
      })
      createEffect(() => {
        if (enabled()) {
          try {
            read()
          } catch (error) {
            expect(error).toBeUndefined()
          }
        }
      })
    })
    try {
      batch(() => enabled(false))
      batch(() => input(1))
      expect(attempts).toBe(1)
      batch(() => enabled(true))
      expect(attempts).toBe(2)
    } finally {
      scope.dispose()
    }
  })

  it('allows an imperative retry of an unobserved first failure', () => {
    const s = createSignal(1)
    let fail = true
    const read = createMemo(() => {
      const n = s()
      if (fail) throw new Error('retry')
      return n
    })
    expect(read).toThrow('retry')
    fail = false
    expect(read()).toBe(1)
  })

  it('retries computed after initial throw and drops stale dependencies', () => {
    const mode = rawSignal(true)
    const active = rawSignal(0)
    const stale = rawSignal(0)
    let runs = 0

    const derived = rawComputed(() => {
      runs++
      if (mode()) {
        active()
        throw new Error('boom')
      }
      return stale()
    })

    expect(() => derived()).toThrow('boom')
    expect(runs).toBe(1)

    rawBatch(() => {
      mode(false)
    })
    expect(derived()).toBe(0)
    expect(runs).toBe(2)

    rawBatch(() => {
      active(1)
    })
    // active should no longer be subscribed after the successful retry.
    expect(derived()).toBe(0)
    expect(runs).toBe(2)

    rawBatch(() => {
      stale(1)
    })
    expect(derived()).toBe(1)
    expect(runs).toBe(3)
  })

  it('removes stale dependencies when computed throws during update', async () => {
    const mode = createSignal(false)
    const active = createSignal(0)
    const stale = createSignal(0)
    let runs = 0
    let errors = 0

    const root = createRoot(() => {
      registerErrorHandler(() => {
        errors++
        return true
      })
      const derived = createMemo(() => {
        if (mode()) {
          active()
          throw new Error('boom')
        }
        return stale()
      })

      return createEffect(() => {
        runs++
        derived()
      })
    })

    expect(runs).toBe(1)

    mode(true)
    await tick()
    expect(runs).toBe(2)
    expect(errors).toBe(1)

    stale(1)
    await tick()
    expect(runs).toBe(2)
    expect(errors).toBe(1)

    active(1)
    await tick()
    expect(runs).toBe(3)
    expect(errors).toBe(2)

    root.dispose()
  })
})
