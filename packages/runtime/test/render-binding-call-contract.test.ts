import { describe, expect, it } from 'vitest'

import { batch, createRoot, onCleanup } from '../src/index'
import { createSignal } from '../src/advanced'
import { createEffect, createRenderBinding, createRenderTransaction } from '../src/effect'
import { getCurrentRoot } from '../src/lifecycle'

describe('managed preparation and commit calls', () => {
  it('runs each binding under its owner and restores a foreign caller after failure', () => {
    const source = createSignal(0)
    const calls: unknown[] = []
    const owner = createRoot(() => {
      createRenderBinding(
        () => {
          calls.push(getCurrentRoot())
          return source()
        },
        value => {
          calls.push(getCurrentRoot())
          if (value) throw new Error('commit failed')
        },
      )
      return getCurrentRoot()
    })
    const caller = createRoot(() => {
      const before = getCurrentRoot()
      expect(() => batch(() => source(1))).toThrow('commit failed')
      expect(getCurrentRoot()).toBe(before)
    })
    try {
      expect(calls).toHaveLength(4)
      for (const root of calls) expect(root).toBe(owner.value)
    } finally {
      caller.dispose()
      owner.dispose()
    }
  })

  it('keeps ordinary callbacks argument-free and passes one prepared value to a binding', () => {
    const calls: [string, number, unknown?][] = []
    const owner = createRoot(() => {
      createEffect(function () {
        calls.push(['effect', arguments.length])
      })
      createRenderTransaction(function () {
        calls.push(['transaction', arguments.length])
      })
      createRenderBinding(
        () => undefined,
        function (value) {
          calls.push(['commit', arguments.length, value])
        },
      )
    })
    expect(calls).toEqual([
      ['effect', 0],
      ['transaction', 0],
      ['commit', 1, undefined],
    ])
    owner.dispose()
  })

  it('carries falsy values across nested binding setup in cleanup', () => {
    const values = [false, undefined, null, 0, '', NaN, Symbol()]
    const version = createSignal(0)
    const applied: unknown[] = []
    const owner = createRoot(() => {
      createRenderBinding(
        () => values[version()],
        value => {
          applied.push(value)
          return () => {
            createRenderBinding(
              () => true,
              nested => {
                applied.push(nested)
              },
            )
          }
        },
      )
    })
    try {
      for (let i = 1; i < values.length; i++) batch(() => version(i))
      expect(applied).toEqual(values.flatMap((value, i) => (i ? [true, value] : [value])))
    } finally {
      owner.dispose()
    }
  })

  it('never exposes the internal owner as a callback receiver, including on reruns', () => {
    const version = createSignal(0)
    const receivers: unknown[] = []
    const owner = createRoot(() => {
      createEffect(function (this: unknown) {
        version()
        receivers.push(this)
      })
      createRenderBinding(
        function (this: unknown) {
          receivers.push(this)
          return version()
        },
        function (this: unknown) {
          receivers.push(this)
        },
      )
    })
    try {
      batch(() => version(1))
      expect(receivers).toEqual(Array(6).fill(undefined))
    } finally {
      owner.dispose()
    }
  })

  it('preserves prepared value identity, cleanup order and disposal', () => {
    const first = () => 'first'
    const second = () => 'second'
    const source = createSignal(first)
    const events: unknown[] = []
    const owner = createRoot(() => {
      createRenderBinding(
        () => {
          const value = source()
          events.push(['prepare', value])
          return value
        },
        value => {
          events.push(['commit', value])
          onCleanup(() => events.push(['registered', value]))
          return () => events.push(['returned', value])
        },
      )
    })
    batch(() => source(second))
    owner.dispose()
    batch(() => source(first))
    expect(events).toEqual([
      ['prepare', first],
      ['commit', first],
      ['prepare', second],
      ['returned', first],
      ['registered', first],
      ['commit', second],
      ['returned', second],
      ['registered', second],
    ])
  })
})
