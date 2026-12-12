import { describe, expect, it } from 'vitest'

import { batch, createEffect } from '../src/index'
import { createStore } from '../src/store'

describe('store array partial truncation', () => {
  it.each(['delete', 'set', 'defineProperty'] as const)(
    'exposes inherited entries lazily after removal via %s',
    operation => {
      const raw: Array<number | undefined> = [undefined]
      let reads = 0
      Object.setPrototypeOf(
        raw,
        Object.create(Array.prototype, {
          0: {
            get() {
              reads++
              return 8
            },
          },
        }),
      )
      const [state] = createStore(raw)
      const seen: unknown[] = []
      const stop = createEffect(() => {
        seen.push(state[0])
      })
      try {
        batch(() => {
          if (operation === 'delete') delete state[0]
          else if (operation === 'set') state.length = 0
          else Object.defineProperty(state, 'length', { value: 0 })
          expect(reads).toBe(0)
        })
        expect(seen).toEqual([undefined, 8])
        expect(reads).toBe(1)
        batch(() => {
          delete state[0]
        })
        expect(reads).toBe(1)
      } finally {
        stop()
      }
    },
  )

  it('publishes inherited data after a length definition deletes an own undefined', () => {
    const raw: Array<number | undefined> = [undefined]
    Object.setPrototypeOf(raw, Object.create(Array.prototype, { 0: { value: 4, writable: true } }))
    const [items] = createStore(raw)
    const seen: unknown[] = []
    const stop = createEffect(() => {
      seen.push(items[0])
    })
    try {
      batch(() => {
        Object.defineProperty(items, 'length', { value: 0 })
      })
      batch(() => {
        items[0] = undefined
      })
      expect(seen).toEqual([undefined, 4, undefined])
    } finally {
      stop()
    }
  })

  it.each(['set', 'defineProperty'] as const)(
    'notifies the actual mutation when Reflect.%s cannot remove a nonconfigurable index',
    operation => {
      const raw = [0, 1, 2, 3]
      Object.defineProperty(raw, '2', { configurable: false })
      const [state] = createStore(raw)
      const seen: Array<{
        length: number
        last: number | undefined
        present: boolean
        keys: string[]
      }> = []
      const stop = createEffect(() => {
        seen.push({
          length: state.length,
          last: state[3],
          present: 3 in state,
          keys: Object.keys(state),
        })
      })

      try {
        batch(() => {
          const result =
            operation === 'set'
              ? Reflect.set(state, 'length', 1)
              : Reflect.defineProperty(state, 'length', { value: 1 })
          expect(result).toBe(false)
        })
        expect(raw.length).toBe(3)
        expect(seen).toEqual([
          { length: 4, last: 3, present: true, keys: ['0', '1', '2', '3'] },
          { length: 3, last: undefined, present: false, keys: ['0', '1', '2'] },
        ])
      } finally {
        stop()
      }
    },
  )
})
