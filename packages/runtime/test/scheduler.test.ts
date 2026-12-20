import { describe, it, expect, vi } from 'vitest'

import { createEffect, createMemo, batch } from '../src/index'
import { createSignal } from '../src/advanced'
import { startTransition, useTransition, useDeferredValue } from '../src/scheduler'

const tick = () =>
  new Promise<void>(resolve =>
    typeof queueMicrotask === 'function'
      ? queueMicrotask(resolve)
      : Promise.resolve().then(resolve),
  )

describe('Multi-Priority Scheduler', () => {
  describe('Priority Queue', () => {
    it('accepts the first transition during a synchronous drain', () => {
      const first = createSignal(0)
      const urgent = createSignal(0)
      const deferred = createSignal(0)
      const log: string[] = []
      const stopFirst = createEffect(() => {
        if (first()) {
          startTransition(() => deferred(1))
          urgent(1)
        }
      })
      const stopUrgent = createEffect(() => {
        if (urgent()) log.push('urgent')
      })
      const stopDeferred = createEffect(() => {
        if (deferred()) log.push('deferred')
      })
      try {
        batch(() => first(1))
        expect(log).toEqual(['urgent', 'deferred'])
      } finally {
        stopFirst()
        stopUrgent()
        stopDeferred()
      }
    })

    it('high priority tasks execute before low priority', async () => {
      const order: string[] = []
      const count = createSignal(0)

      createEffect(() => {
        count()
        order.push('effect')
      })

      // Clear initial effect run
      order.length = 0

      // Start a transition (low priority)
      startTransition(() => {
        count(1)
        order.push('transition-triggered')
      })

      // Immediately trigger high priority
      count(2)
      order.push('high-triggered')

      await tick()
      await tick()

      // Effect should have run twice (once for high, once for low)
      // High priority update (count=2) should execute first
      expect(order).toContain('transition-triggered')
      expect(order).toContain('high-triggered')
    })

    it('low priority effects are queued separately', async () => {
      const highSignal = createSignal(0)
      const lowSignal = createSignal(0)
      const runs: { type: string; value: number }[] = []

      createEffect(() => {
        runs.push({ type: 'high', value: highSignal() })
      })

      createEffect(() => {
        runs.push({ type: 'low', value: lowSignal() })
      })

      // Clear initial runs
      runs.length = 0

      // Trigger low priority update
      startTransition(() => {
        lowSignal(1)
      })

      // Trigger high priority update
      highSignal(1)

      await tick()
      await tick()

      // Both effects should have run
      expect(runs.some(r => r.type === 'high' && r.value === 1)).toBe(true)
      expect(runs.some(r => r.type === 'low' && r.value === 1)).toBe(true)
    })

    it('promotes low-queued effects after a high-priority write', async () => {
      const lowOnly = createSignal(0)
      const shared = createSignal(0)
      const order: string[] = []

      createEffect(() => {
        order.push(`low:${lowOnly()}`)
      })

      createEffect(() => {
        order.push(`shared:${shared()}`)
      })

      order.length = 0

      startTransition(() => {
        lowOnly(1)
        shared(1)
      })

      shared(2)

      await tick()
      await tick()

      expect(order[0]).toBe('shared:2')
      expect(order).toContain('low:1')
      expect(order.filter(item => item.startsWith('shared:'))).toEqual(['shared:2'])
    })

    it('promotes all shared subscribers without promoting unrelated low work', async () => {
      const lowOnly = createSignal(0)
      const shared = createSignal(0)
      const order: string[] = []

      createEffect(() => {
        order.push(`low:${lowOnly()}`)
      })

      createEffect(() => {
        order.push(`shared-a:${shared()}`)
      })

      createEffect(() => {
        order.push(`shared-b:${shared()}`)
      })

      order.length = 0

      startTransition(() => {
        lowOnly(1)
        shared(1)
      })

      shared(2)

      await tick()
      await tick()

      expect(order.slice(0, 2).sort()).toEqual(['shared-a:2', 'shared-b:2'])
      expect(order[2]).toBe('low:1')
    })

    it('promotes an urgent write through already pending shared memo chains', () => {
      const other = createSignal(0)
      const source = createSignal(0)
      const shared = createMemo(() => source() + 1)
      const a = createMemo(() => shared() * 2)
      const b = createMemo(() => shared() * 3)
      const order: string[] = []
      const slow = createEffect(() => {
        order.push('low ' + other())
      })
      const fast = createEffect(() => {
        order.push('derived ' + (a() + b()))
      })
      order.length = 0
      try {
        batch(() => {
          startTransition(() => {
            other(1)
            source(1)
          })
          source(2)
        })
        expect(order).toEqual(['derived 15', 'low 1'])
      } finally {
        slow()
        fast()
      }
    })

    it.each([false, true])(
      'preserves parent-first cleanup on an urgent child write (already queued: %s)',
      queued => {
        const parent = createSignal(0)
        const child = createSignal(0)
        const calls: string[] = []
        const stop = createEffect(() => {
          const generation = parent()
          createEffect(() => {
            calls.push(generation + '/' + child())
          })
        })
        try {
          batch(() => {
            startTransition(() => {
              if (queued) child(1)
              parent(1)
            })
            child(2)
          })
          expect(calls).toEqual(['0/0', '1/2'])
        } finally {
          stop()
        }
      },
    )

    it('keeps transition-only work in the low-priority queue', async () => {
      const lowA = createSignal(0)
      const lowB = createSignal(0)
      const high = createSignal(0)
      const order: string[] = []

      createEffect(() => {
        order.push(`low-a:${lowA()}`)
      })

      createEffect(() => {
        order.push(`low-b:${lowB()}`)
      })

      createEffect(() => {
        order.push(`high:${high()}`)
      })

      order.length = 0

      startTransition(() => {
        lowA(1)
        lowB(1)
      })

      high(1)

      await tick()
      await tick()

      expect(order[0]).toBe('high:1')
      expect(order.slice(1).sort()).toEqual(['low-a:1', 'low-b:1'])
    })

    it.each(['signal', 'memo'])(
      'keeps sibling %s reads at transition priority when urgent work arrives mid-flush',
      async kind => {
        const source = createSignal(0)
        const read = kind === 'memo' ? createMemo(() => source()) : source
        const urgent = createSignal(0)
        const order: string[] = []
        const stops = [
          createEffect(() => {
            if (!read()) return
            order.push('first')
            urgent(1)
          }),
          createEffect(() => {
            if (read()) order.push('second')
          }),
          createEffect(() => {
            if (urgent()) order.push('urgent')
          }),
        ]
        try {
          startTransition(() => source(1))
          await tick()
          await tick()
          expect(order).toEqual(['first', 'urgent', 'second'])
        } finally {
          for (const stop of stops) stop()
        }
      },
    )

    it('does not promote transition subscribers on an imperative read', () => {
      const low = createSignal(0)
      const high = createSignal(0)
      const order: string[] = []
      const a = createEffect(() => {
        if (low()) order.push('low')
      })
      const b = createEffect(() => {
        if (high()) order.push('high')
      })
      try {
        batch(() => {
          startTransition(() => low(1))
          expect(low()).toBe(1)
          high(1)
        })
        expect(order).toEqual(['high', 'low'])
      } finally {
        a()
        b()
      }
    })

    it.each([false, true])(
      'resumes the low-priority suffix once after an urgent write (throw: %s)',
      async shouldThrow => {
        const source = createSignal(0)
        const sibling = createSignal(0)
        const urgent = createSignal(0)
        const order: string[] = []
        const stops = [
          createEffect(() => {
            if (!source()) return
            order.push('first')
            batch(() => urgent(1))
            if (shouldThrow) throw new Error('low priority failed')
          }),
          createEffect(() => {
            if (sibling()) order.push('second')
          }),
          createEffect(() => {
            if (urgent()) order.push('urgent')
          }),
        ]

        try {
          const update = () =>
            batch(() =>
              startTransition(() => {
                source(1)
                sibling(1)
              }),
            )
          if (shouldThrow) expect(update).toThrow('low priority failed')
          else update()
          expect(order).toEqual(['first'])
          await tick()
          await tick()
          expect(order).toEqual(['first', 'urgent', 'second'])
        } finally {
          for (const stop of stops) stop()
        }
      },
    )

    it('preserves the suffix of a large interrupted queue and accepts a second batch', async () => {
      const low = createSignal(0)
      const high = createSignal(0)
      const order: number[] = []
      const ids = Array.from({ length: 2048 }, (_, i) => i)
      const stops = ids.map(i =>
        createEffect(() => {
          const value = low()
          if (!value) return
          order.push(i)
          if (i === 100 && value === 1) high(1)
        }),
      )
      stops.push(
        createEffect(() => {
          if (high()) order.push(-1)
        }),
      )
      try {
        batch(() => startTransition(() => low(1)))
        expect(order).toEqual(ids.slice(0, 101))
        await tick()
        await tick()
        expect(order).toEqual([...ids.slice(0, 101), -1, ...ids.slice(101)])
        order.length = 0
        batch(() => low(2))
        expect(order).toEqual(ids)
      } finally {
        for (const stop of stops.reverse()) stop()
      }
    })

    it('schedules high-priority work queued by the final low-priority effect', async () => {
      const low = createSignal(0)
      const high = createSignal(0)
      const order: string[] = []

      createEffect(() => {
        if (low() !== 1) return
        order.push('low:start')
        batch(() => high(1))
        order.push('low:end')
      })
      createEffect(() => {
        if (high() === 1) order.push('high')
      })

      startTransition(() => low(1))
      await tick()
      await tick()

      expect(order).toEqual(['low:start', 'low:end', 'high'])
    })
  })

  describe('startTransition', () => {
    it('marks updates as low priority', async () => {
      const value = createSignal(0)
      let effectRuns = 0

      createEffect(() => {
        value()
        effectRuns++
      })

      effectRuns = 0 // Reset after initial run

      startTransition(() => {
        value(1)
        value(2)
        value(3)
      })

      await tick()
      await tick()

      // Effect should run once with final value
      expect(effectRuns).toBe(1)
      expect(value()).toBe(3)
    })

    it('can be nested with batch', async () => {
      const value = createSignal(0)
      let effectRuns = 0

      createEffect(() => {
        value()
        effectRuns++
      })

      effectRuns = 0

      startTransition(() => {
        batch(() => {
          value(1)
          value(2)
        })
      })

      await tick()

      expect(effectRuns).toBe(1)
      expect(value()).toBe(2)
    })
  })

  describe('useTransition', () => {
    it('returns pending state during transition', async () => {
      const [isPending, start] = useTransition()
      const pendingStatesInEffect: boolean[] = []

      const value = createSignal(0)

      createEffect(() => {
        value()
        // Capture pending state when effect runs
        pendingStatesInEffect.push(isPending())
      })

      // Initial state
      expect(isPending()).toBe(false)
      expect(pendingStatesInEffect).toEqual([false]) // Initial effect run

      // Capture pending state during transition callback
      let pendingDuringCallback = false
      start(() => {
        pendingDuringCallback = isPending()
        value(1)
      })

      // Pending should be true during the transition callback
      expect(pendingDuringCallback).toBe(true)

      await tick()
      await tick()

      // After transition completes, pending should be false
      expect(isPending()).toBe(false)
    })

    it('start function triggers low priority update', async () => {
      const [, start] = useTransition()
      const value = createSignal(0)
      let effectRuns = 0

      createEffect(() => {
        value()
        effectRuns++
      })

      effectRuns = 0

      start(() => {
        value(1)
      })

      await tick()
      await tick()

      expect(effectRuns).toBe(1)
      expect(value()).toBe(1)
    })

    it('keeps pending true until async transition work resolves', async () => {
      const [isPending, start] = useTransition()
      let resolveWork: (() => void) | undefined
      const work = new Promise<void>(resolve => {
        resolveWork = resolve
      })

      start(() => work)
      expect(isPending()).toBe(true)

      await tick()
      expect(isPending()).toBe(true)

      resolveWork!()
      await tick()
      await tick()
      expect(isPending()).toBe(false)
    })

    it('clears pending and reports async transition rejections', async () => {
      const [isPending, start] = useTransition()
      const error = new Error('transition failed')
      const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {})

      start(() => Promise.reject(error))
      expect(isPending()).toBe(true)

      await tick()
      await tick()

      expect(isPending()).toBe(false)
      expect(errorSpy).toHaveBeenCalledWith('[fict/transition] Async transition failed.', error)
      errorSpy.mockRestore()
    })

    it('rethrows undefined errors from transition callbacks and clears pending', () => {
      const [isPending, start] = useTransition()
      let caught: unknown = null

      try {
        start(() => {
          throw undefined
        })
      } catch (err) {
        caught = err
      }

      expect(caught).toBe(undefined)
      expect(isPending()).toBe(false)
    })

    it('assimilates a transition thenable using one read and its original receiver', async () => {
      const [isPending, start] = useTransition()
      let reads = 0
      let resolveWork: (() => void) | undefined
      let receiver: unknown
      const result = Object.defineProperty({}, 'then', {
        get() {
          if (++reads > 1) return undefined
          return Object.assign(
            function (this: unknown, resolve: () => void) {
              receiver = this
              resolveWork = resolve
            },
            { bind: undefined },
          )
        },
      }) as PromiseLike<unknown>

      start(() => result)
      expect(resolveWork).toBeUndefined()
      await tick()
      await tick()
      expect(reads).toBe(1)
      expect(receiver).toBe(result)
      expect(isPending()).toBe(true)
      resolveWork!()
      await tick()
      await tick()
      expect(isPending()).toBe(false)
    })

    it('does not read the then property twice on a native transition Promise', async () => {
      const [isPending, start] = useTransition()
      let reads = 0
      const work = Promise.resolve()
      Object.defineProperty(work, 'then', {
        get() {
          if (++reads > 1) throw new Error('unexpected second read')
          return Promise.prototype.then
        },
      })
      start(() => work)
      expect(isPending()).toBe(true)
      await tick()
      await tick()
      expect(reads).toBe(1)
      expect(isPending()).toBe(false)
    })

    it('clears pending when inspecting a transition thenable throws', () => {
      const [isPending, start] = useTransition()
      const error = new Error('broken then getter')
      const result = Object.defineProperty({}, 'then', {
        get() {
          throw error
        },
      }) as PromiseLike<unknown>

      expect(() => start(() => result)).toThrow(error)
      expect(isPending()).toBe(false)
    })

    it('preserves pending work when an overlapping thenable getter throws', async () => {
      const [isPending, start] = useTransition()
      let resolveWork: (() => void) | undefined
      const work = new Promise<void>(resolve => {
        resolveWork = resolve
      })
      const error = new Error('overlapping broken then getter')
      const result = Object.defineProperty({}, 'then', {
        get() {
          throw error
        },
      }) as PromiseLike<unknown>

      start(() => work)
      expect(() => start(() => result)).toThrow(error)
      expect(isPending()).toBe(true)

      resolveWork!()
      await tick()
      await tick()
      expect(isPending()).toBe(false)
    })

    it.each(['constructor', 'catch'] as const)(
      'clears pending when a transition Promise %s accessor throws',
      accessor => {
        const [isPending, start] = useTransition()
        const error = new Error(`transition ${accessor} getter boom`)
        const result = Promise.resolve()
        Object.defineProperty(result, accessor, {
          get() {
            throw error
          },
        })

        expect(() => start(() => result)).toThrow(error)
        expect(isPending()).toBe(false)
      },
    )

    it('ends poisoned transition assimilation only once alongside pending work', async () => {
      const [isPending, start] = useTransition()
      let resolveWork: (() => void) | undefined
      const work = new Promise<void>(resolve => {
        resolveWork = resolve
      })
      const error = new Error('transition finally boom')
      const result = Promise.resolve()
      Object.defineProperty(result, 'catch', {
        value() {
          return {
            finally(callback: () => void) {
              callback()
              callback()
              throw error
            },
          }
        },
      })

      start(() => work)
      expect(() => start(() => result)).toThrow(error)
      expect(isPending()).toBe(true)

      resolveWork!()
      await tick()
      await tick()
      expect(isPending()).toBe(false)
    })
  })

  describe('useDeferredValue', () => {
    it('creates a deferred version of a value', async () => {
      const source = createSignal(0)
      const deferred = useDeferredValue(() => source())

      // Initially both should be equal
      expect(deferred()).toBe(0)

      // Update source
      source(1)
      await tick()
      await tick()
      await tick()

      // Deferred should eventually catch up
      expect(deferred()).toBe(1)
    })

    it('deferred value lags behind source during rapid updates', async () => {
      const source = createSignal(0)
      const deferred = useDeferredValue(() => source())

      const deferredValues: number[] = []
      createEffect(() => {
        deferredValues.push(deferred())
      })

      // Rapid updates
      source(1)
      source(2)
      source(3)

      await tick()

      // Source should be at final value
      expect(source()).toBe(3)

      await tick()
      await tick()
      await tick()

      // Deferred should eventually match
      expect(deferred()).toBe(3)
    })
  })

  describe('Integration', () => {
    it('works with existing batch mechanism', async () => {
      const value = createSignal(0)
      const runs: number[] = []

      createEffect(() => {
        runs.push(value())
      })

      runs.length = 0

      batch(() => {
        startTransition(() => {
          value(1)
        })
        value(2) // This should be high priority but batched
      })

      await tick()
      await tick()

      // Both updates should have been processed
      expect(value()).toBe(2)
    })
  })
})
