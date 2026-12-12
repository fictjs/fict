import { batch, createEffect } from '@fictjs/runtime'
import { createStore } from '@fictjs/runtime/internal'
import { describe, expect, it } from 'vitest'

import { $store } from '../src/store'

const internalStore = <T extends object>(raw: T) => createStore(raw)[0]

describe.each([
  ['$store', $store],
  ['createStore', internalStore],
] as const)('%s property updates', (_, store) => {
  it('does not subscribe a writer to the implicit descriptor read', () => {
    const state = store({ total: 0 })
    let writes = 0
    const stop = createEffect(() => {
      writes++
      state.total = 1
    })
    try {
      batch(() => {
        Object.defineProperty(state, 'total', { enumerable: false })
      })
      expect(writes).toBe(1)
    } finally {
      stop()
    }
  })

  it.each(['own', 'inherited', 'unchanged'])(
    'publishes changes made before a setter throws (%s)',
    kind => {
      const failure = new Error('after write')
      let reads = 0
      const source = {
        get total() {
          reads++
          return 1
        },
        set total(value: number) {
          if (kind !== 'unchanged') {
            Object.defineProperty(this, 'total', { value, enumerable: kind === 'inherited' })
          }
          throw failure
        },
      }
      const raw: typeof source = kind === 'inherited' ? Object.create(source) : source
      const state = store(raw)
      const values: number[] = []
      const keys: string[][] = []
      const stop = createEffect(() => {
        values.push(state.total)
      })
      const stopKeys = createEffect(() => {
        keys.push(Object.keys(state))
      })
      try {
        batch(() => {
          expect(() => {
            state.total = 3
          }).toThrow(failure)
          expect(reads).toBe(1)
        })
        expect(values).toEqual(kind === 'unchanged' ? [1] : [1, 3])
        expect(reads).toBe(1)
        expect(keys).toEqual(
          kind === 'inherited' ? [[], ['total']] : kind === 'own' ? [['total'], []] : [['total']],
        )
      } finally {
        stop()
        stopKeys()
      }
    },
  )
})
