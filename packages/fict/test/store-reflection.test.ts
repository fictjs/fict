import { batch, createEffect } from '@fictjs/runtime'
import { createStore } from '@fictjs/runtime/internal'
import { describe, expect, it } from 'vitest'

import { $store } from '../src/store'

const internalStore = <T extends object>(raw: T) => createStore(raw)[0]

describe.each([
  ['$store', $store],
  ['createStore', internalStore],
] as const)('%s property updates', (_, store) => {
  it.each(['freeze', 'define', 'accessor'])(
    'updates readers when a locked property must return the original object (%s)',
    kind => {
      const child = { total: 1 }
      const state = store(
        kind === 'accessor'
          ? {
              get child() {
                return child
              },
            }
          : { child },
      )
      const identities: boolean[] = []
      const stop = createEffect(() => {
        identities.push(state.child === child)
      })
      try {
        batch(() => {
          if (kind === 'freeze') Object.freeze(state)
          else
            Object.defineProperty(state, 'child', {
              value: child,
              configurable: false,
              writable: false,
            })
        })
        expect(state.child).toBe(child)
        batch(() => Object.freeze(state))
        expect(identities).toEqual([false, true])
      } finally {
        stop()
      }
    },
  )

  it('keeps primitive readers stable when only property flags change', () => {
    const state = store({ total: 1 })
    const values: number[] = []
    const stop = createEffect(() => {
      values.push(state.total)
    })
    try {
      batch(() => Object.freeze(state))
      expect(values).toEqual([1])
    } finally {
      stop()
    }
  })

  it('keeps signed zero and NaN consistent for values and descriptors', () => {
    const state = store({ value: 0 })
    const values: number[] = []
    const descriptors: number[] = []
    const stop = createEffect(() => {
      values.push(state.value)
    })
    const stopDescriptors = createEffect(() => {
      descriptors.push(Object.getOwnPropertyDescriptor(state, 'value')!.value)
    })
    try {
      batch(() => {
        state.value = -0
      })
      expect(state.value).toBe(-0)
      batch(() => Object.defineProperty(state, 'value', { value: 0 }))
      batch(() => {
        state.value = NaN
      })
      batch(() => {
        state.value = NaN
      })
      expect(values).toEqual([0, -0, 0, NaN])
      expect(descriptors).toEqual(values)
    } finally {
      stop()
      stopDescriptors()
    }
  })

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

it('updates readers when freezing a public store releases a bound method', () => {
  const method = () => 1
  const state = $store({ method })
  const identities: boolean[] = []
  const bound = state.method
  const stop = createEffect(() => {
    identities.push(state.method === method)
  })
  try {
    batch(() => Object.seal(state))
    expect(state.method).toBe(bound)
    expect(identities).toEqual([false])
    batch(() => Object.freeze(state))
    expect(state.method).toBe(method)
    expect(identities).toEqual([false, true])
  } finally {
    stop()
  }
})
