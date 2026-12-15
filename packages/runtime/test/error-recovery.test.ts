import { describe, expect, it } from 'vitest'

import {
  __resetReactiveState,
  batch as rawBatch,
  computed as rawComputed,
  effect as rawEffect,
  effectWithCleanup as rawEffectWithCleanup,
  signal as rawSignal,
} from '../src/signal'

const tick = () =>
  new Promise<void>(resolve =>
    typeof queueMicrotask === 'function'
      ? queueMicrotask(resolve)
      : Promise.resolve().then(resolve),
  )

describe('effect self-write convergence', () => {
  it('preserves self-writes made through a nested batch during a flush', () => {
    __resetReactiveState()
    const value = rawSignal(0)
    const seen: number[] = []

    rawEffect(() => {
      const current = value()
      seen.push(current)
      if (current === 1) {
        rawBatch(() => value(2))
      }
    })

    rawBatch(() => value(1))
    expect(seen).toEqual([0, 1, 2])

    rawBatch(() => value(3))
    expect(seen).toEqual([0, 1, 2, 3])
  })

  it('does not run sibling effects reentrantly from a nested batch', () => {
    __resetReactiveState()
    const value = rawSignal(0)
    const order: string[] = []

    rawEffect(() => {
      if (value() !== 1) return
      order.push('first:start')
      rawBatch(() => {})
      order.push('first:end')
    })
    rawEffect(() => {
      if (value() === 1) order.push('second')
    })

    rawBatch(() => value(1))

    expect(order).toEqual(['first:start', 'first:end', 'second'])
  })

  it('re-runs an effect that writes its own dependency until it converges', async () => {
    __resetReactiveState()
    const x = rawSignal(0)
    let runs = 0

    rawEffect(() => {
      runs++
      const value = x()
      if (value >= 1 && value < 5) x(value + 1)
    })

    rawBatch(() => x(1))
    for (let i = 0; i < 10; i++) await tick()

    expect(x()).toBe(5)
    expect(runs).toBeGreaterThanOrEqual(5)
  })

  it('observes a self-write made during the initial run', async () => {
    __resetReactiveState()
    const y = rawSignal(0)
    const seen: number[] = []

    rawEffect(() => {
      const value = y()
      seen.push(value)
      if (value === 0) y(1)
    })

    for (let i = 0; i < 5; i++) await tick()

    expect(seen[seen.length - 1]).toBe(1)
    expect(y()).toBe(1)
  })
})

describe('scheduler error recovery', () => {
  it('still delivers the update to sibling effects after one effect throws', async () => {
    __resetReactiveState()
    const s = rawSignal(0)
    const first: number[] = []
    const second: number[] = []

    rawEffect(() => {
      const value = s()
      first.push(value)
      if (value === 1) throw new Error('effect boom')
    })
    rawEffect(() => {
      second.push(s())
    })

    expect(first).toEqual([0])
    expect(second).toEqual([0])

    expect(() => rawBatch(() => s(1))).toThrow('effect boom')
    await tick()
    await tick()

    expect(second).toContain(1)
  })

  it('keeps the queue healthy for later writes after a mid-flush throw', async () => {
    __resetReactiveState()
    const s = rawSignal(0)
    const seen: number[] = []

    rawEffect(() => {
      const value = s()
      if (value === 1) throw new Error('effect boom')
      seen.push(value)
    })

    expect(() => rawBatch(() => s(1))).toThrow('effect boom')
    s(2)
    await tick()
    await tick()

    expect(seen).toContain(2)
  })

  it('keeps a throwing memo throwing until its dependencies change', () => {
    __resetReactiveState()
    const flag = rawSignal(false)
    const memo = rawComputed(() => {
      if (flag()) throw new Error('memo boom')
      return 1
    })

    expect(memo()).toBe(1)

    flag(true)
    expect(() => memo()).toThrow('memo boom')
    // A second read must retry and rethrow, not serve the stale pre-throw value.
    expect(() => memo()).toThrow('memo boom')

    flag(false)
    expect(memo()).toBe(1)
  })

  it('skips unchanged memo cleanups and retries a pending effect after cleanup fails', () => {
    const source = rawSignal(0)
    const parity = rawComputed(() => source() % 2)
    const values: number[] = []
    const cleanups: number[] = []
    const stop = rawEffectWithCleanup(
      () => {
        values.push(parity())
      },
      () => {
        cleanups.push(parity())
        if (cleanups.length === 1) throw new Error('retry')
      },
    )
    try {
      rawBatch(() => source(2))
      expect(cleanups).toEqual([])
      expect(() => rawBatch(() => source(3))).toThrow('retry')
      rawBatch(() => source(4))
      expect(values).toEqual([0, 0])
      expect(cleanups).toEqual([0, 1])
    } finally {
      stop()
    }
  })

  it('does not brick an effect whose cleanup throws', async () => {
    __resetReactiveState()
    const s = rawSignal(0)
    const runs: number[] = []
    let shouldThrow = false

    rawEffectWithCleanup(
      () => {
        runs.push(s())
      },
      () => {
        if (shouldThrow) throw new Error('cleanup boom')
      },
    )

    expect(runs).toEqual([0])

    shouldThrow = true
    expect(() => rawBatch(() => s(1))).toThrow('cleanup boom')

    shouldThrow = false
    s(2)
    await tick()
    await tick()

    expect(runs).toContain(2)
  })
})
