import { describe, expect, it } from 'vitest'

import { resetCycleProtectionStateForTests, setCycleProtectionOptions } from '../src/cycle-guard'
import { createPostEffect } from '../src/effect'
import { createEffect, createMemo, createRoot, onCleanup, untrack } from '../src/index'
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

  describe('when something reads the new value before the run ends', () => {
    type Values = { value: () => number; double: () => number }
    const readers: [string, (values: Values) => void][] = [
      ['nothing', () => {}],
      ['the effect', ({ value }) => value()],
      ['the effect without tracking', ({ value }) => untrack(value)],
      ['a memo', ({ double }) => untrack(double)],
      ['a nested effect', ({ value }) => rawEffect(() => void value())],
      ['a flush of other effects', () => rawBatch(() => {})],
    ]
    const effects = { createEffect, createPostEffect }

    for (const [kind, create] of Object.entries(effects)) {
      it.each(readers)(`re-runs a ${kind} after a read by %s`, async (_, read) => {
        for (const during of ['first run', 'update']) {
          __resetReactiveState()
          const value = rawSignal(0)
          const start = rawSignal(during === 'first run')
          const seen: number[] = []
          const { dispose } = createRoot(() => {
            const double = createMemo(() => value() * 2)
            createEffect(() => void value())
            create(() => {
              if (!start()) return
              const current = value()
              seen.push(current)
              if (current < 3) {
                value(current + 1)
                read({ value, double })
              }
            })
          })

          rawBatch(() => start(true))
          await tick()

          expect(seen, during).toEqual([0, 1, 2, 3])
          dispose()
        }
      })
    }

    it('runs the cleanup of every run with the value of that run', async () => {
      __resetReactiveState()
      const page = rawSignal(1)
      const last = rawSignal(9)
      const log: string[] = []
      const { dispose } = createRoot(() => {
        createEffect(() => {
          if (page() > last()) page(last())
          log.push(`load ${page()}`)
          onCleanup(() => {
            log.push(`stop ${page()}`)
          })
        })
      })

      rawBatch(() => page(7))
      expect(log.splice(0)).toEqual(['load 1', 'stop 1', 'load 7'])
      rawBatch(() => last(3))
      // The run that saw page 7 is over, and the state it left behind gets a run of its own.
      expect(log.splice(0)).toEqual(['stop 7', 'load 3', 'stop 3', 'load 3'])
      dispose()
      expect(log).toEqual(['stop 3'])
    })

    it.each(Object.entries(effects))(
      're-runs a %s that notified a nested effect before it read the state',
      async (_, create) => {
        __resetReactiveState()
        const progress = rawSignal(0)
        const value = rawSignal(0)
        const seen: number[] = []
        let runs = 0
        const { dispose } = createRoot(() => {
          create(() => {
            createEffect(() => void progress())
            progress(++runs)
            const current = value()
            seen.push(current)
            if (current < 3) value(current + 1)
          })
        })

        await tick()
        expect(seen).toEqual([0, 1, 2, 3])
        rawBatch(() => value(9))
        expect(seen).toEqual([0, 1, 2, 3, 9])
        dispose()
      },
    )

    it('does not re-run an effect that reads the state only after it wrote it', () => {
      __resetReactiveState()
      const count = rawSignal(1)
      const total = rawSignal(0)
      const seen: number[] = []

      rawEffect(() => {
        total(count() * 10)
        seen.push(total())
      })
      rawBatch(() => count(2))
      rawBatch(() => count(3))

      expect(seen).toEqual([10, 20, 30])
    })

    it('does not re-run an effect that wrote back the value it had read', () => {
      __resetReactiveState()
      const go = rawSignal(0)
      const busy = rawSignal(false)
      let runs = 0

      rawEffect(() => {
        go()
        if (busy()) return
        runs++
        busy(true)
        busy(false)
      })
      rawBatch(() => go(1))

      expect(runs).toBe(2)
    })

    it('stops an effect that never leaves the state alone', () => {
      __resetReactiveState()
      setCycleProtectionOptions({ devMode: true, maxFlushCyclesPerMicrotask: 50 })
      try {
        const start = rawSignal(false)
        const count = rawSignal(0)
        let runs = 0

        rawEffect(() => {
          if (!start()) return
          runs++
          count(count() + 1)
          count()
        })

        expect(() => rawBatch(() => start(true))).toThrow('flush-budget-exceeded')
        expect(runs).toBeLessThanOrEqual(51)
      } finally {
        resetCycleProtectionStateForTests()
      }
    })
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
