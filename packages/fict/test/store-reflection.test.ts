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

  it('wraps a record with a store prototype independently and tracks shadowing', () => {
    const parent = store({ count: 1 })
    const raw = Object.create(parent) as { count?: number }
    Object.defineProperty(raw, 'count', { value: 4, writable: true, configurable: true })
    const child = store(raw)
    expect(child).not.toBe(raw)
    expect(child).not.toBe(parent)
    expect(store(child)).toBe(child)
    const seen: (number | undefined)[] = []
    const stop = createEffect(() => {
      seen.push(child.count)
    })
    try {
      batch(() => {
        child.count = 5
      })
      batch(() => {
        delete child.count
      })
      batch(() => {
        parent.count = 8
      })
      batch(() => {
        child.count = 1
      })
      batch(() => {
        parent.count = 10
      })
      expect(seen).toEqual([4, 5, 1, 8, 1])
      expect(child.count).toBe(1)
      expect(parent.count).toBe(10)
    } finally {
      stop()
    }
  })

  it('resubscribes to inherited values and presence even when deletion exposes the same value', () => {
    const parent = store<{ count?: number }>({ count: 1 })
    const child = store(Object.create(parent) as { count?: number })
    child.count = 1
    let value: number | undefined
    let present = false
    const stopValue = createEffect(() => {
      value = child.count
    })
    const stopPresence = createEffect(() => {
      present = 'count' in child
    })
    try {
      batch(() => {
        delete child.count
      })
      expect([value, present]).toEqual([1, true])
      batch(() => {
        delete parent.count
      })
      expect([value, present]).toEqual([undefined, false])
      batch(() => {
        child.count = 1
      })
      expect([value, present]).toEqual([1, true])
    } finally {
      stopValue()
      stopPresence()
    }
  })

  it.each(['set', 'delete'])(
    'does not subscribe an inherited %s writer to its prototype',
    operation => {
      const parent = store({ count: 1 })
      const child = store(Object.create(parent) as { count?: number })
      const read = createEffect(() => {
        void child.count
      })
      if (operation === 'delete')
        batch(() => {
          child.count = 2
        })
      let writes = 0
      const write = createEffect(() => {
        writes++
        if (operation === 'delete') delete child.count
        else child.count = 3
      })
      try {
        batch(() => {
          parent.count = 4
        })
        expect(writes).toBe(1)
        expect(child.count).toBe(operation === 'delete' ? 4 : 3)
      } finally {
        write()
        read()
      }
    },
  )

  it.each(['own', 'inherited', 'delete'])(
    'releases getter dependencies when replaced by the first observed value (%s)',
    kind => {
      let reads = 0
      const source = {
        count: 1,
        get derived() {
          reads++
          return this.count
        },
      }
      if (kind === 'delete') Object.setPrototypeOf(source, { derived: 1 })
      const raw: typeof source = kind === 'inherited' ? Object.create(source) : source
      const state = store(raw)
      const seen: number[] = []
      const stop = createEffect(() => {
        seen.push(state.derived)
      })
      try {
        batch(() => {
          state.count = 5
        })
        expect(seen).toEqual([1, 5])
        batch(() => {
          if (kind === 'delete') Reflect.deleteProperty(state, 'derived')
          else Object.defineProperty(state, 'derived', { value: 1, configurable: true })
        })
        expect(state.derived).toBe(1)
        expect(seen).toEqual([1, 5, 1])
        batch(() => {
          state.count = 9
        })
        expect(reads).toBe(2)
        expect(seen).toEqual([1, 5, 1])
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

it.each(['parent', 'child'])(
  'binds inherited methods to each store when reading the %s first',
  first => {
    const parent = $store({
      count: 1,
      increment() {
        return ++this.count
      },
    })
    const child = $store(Object.create(parent) as typeof parent)
    child.count = 4
    const initial = first === 'parent' ? parent.increment : child.increment
    const parentMethod = parent.increment
    const childMethod = child.increment
    expect(parentMethod).not.toBe(childMethod)
    expect(initial).toBe(first === 'parent' ? parentMethod : childMethod)
    expect(childMethod()).toBe(5)
    expect(parent.count).toBe(1)
    expect(parentMethod()).toBe(2)
    expect(child.count).toBe(5)
    expect(parent.increment).toBe(parentMethod)
    expect(child.increment).toBe(childMethod)
  },
)
