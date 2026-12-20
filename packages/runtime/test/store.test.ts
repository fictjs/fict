/// <reference lib="es2022.object" />

import { describe, expect, it } from 'vitest'

import { batch, createEffect, createRoot } from '../src/index'
import { createStore, isStoreProxy, unwrapStore } from '../src/internal'
import { createDiffingSignal } from '../src/store'

const tick = () => Promise.resolve()

it.each([
  ['record', {}],
  ['array', []],
  ['map', new Map()],
  ['set', new Set()],
] as const)('keeps the first %s proxy created during a reentrant type check', (_, target) => {
  let nested: object | undefined
  let entered = false
  const raw: object = new Proxy(target, {
    getPrototypeOf(value) {
      if (!entered) {
        entered = true
        nested = createStore(raw)[0]
      }
      return Reflect.getPrototypeOf(value)
    },
  })
  const [state] = createStore(raw)
  expect(nested === state).toBe(true)
  expect(createStore(raw)[0] === state).toBe(true)
  expect(isStoreProxy(nested)).toBe(true)
  expect(unwrapStore(state) === raw).toBe(true)
})

it('never unwraps an object through an inherited store marker', () => {
  const record = { count: 1 }
  const collection = new Map()
  const [read, write] = createDiffingSignal(record)
  for (const [raw, proxy] of [
    [record, createStore(record)[0]],
    [collection, createStore(collection)[0]],
    [record, read()],
  ] as const) {
    expect(isStoreProxy(proxy)).toBe(true)
    expect(unwrapStore(proxy)).toBe(raw)
    const child = Object.create(proxy)
    expect(isStoreProxy(child)).toBe(false)
    expect(unwrapStore(child)).toBe(child)
  }
  const next = { count: 2 }
  write(next)
  expect(unwrapStore(read())).toBe(next)
})

it('preserves receivers and shadow subscriptions across store instances', () => {
  const [parent] = createStore({
    count: 1,
    get receiver(): unknown {
      return this
    },
  })
  const raw = Object.create(parent) as typeof parent
  const [child] = createStore(raw)
  const [other] = createStore([child])
  expect(child.receiver).toBe(child)
  expect(parent.receiver).toBe(parent)
  expect(Reflect.get(child, 'receiver', other)).toBe(other)
  expect(Reflect.get(child, 'receiver', null)).toBeNull()
  expect(unwrapStore(other[0])).toBe(raw)
  expect(createStore(other)[0]).toBe(other)

  const seen: number[] = []
  const stop = createEffect(() => {
    seen.push(child.count)
  })
  try {
    batch(() => {
      Object.defineProperty(child, 'count', { value: 2, configurable: true })
    })
    batch(() => {
      parent.count = 3
    })
    batch(() => {
      Reflect.deleteProperty(child, 'count')
    })
    expect(seen).toEqual([1, 2, 3])
  } finally {
    stop()
  }
})

describe('createStore iteration tracking', () => {
  it('shares a property subscription created during the first descriptor read', () => {
    let pending = true
    let disposeInner = () => {}
    const inner: number[] = []
    const outer: number[] = []
    const raw = new Proxy(
      { count: 0 },
      {
        getOwnPropertyDescriptor(target, key) {
          if (key === 'count' && pending) {
            pending = false
            disposeInner = createRoot(() =>
              createEffect(() => {
                inner.push(state.count)
              }),
            ).dispose
          }
          return Reflect.getOwnPropertyDescriptor(target, key)
        },
      },
    )
    const [state] = createStore(raw)
    const stop = createEffect(() => {
      outer.push(state.count)
    })
    try {
      batch(() => {
        state.count = 1
      })
      stop()
      batch(() => {
        state.count = 2
      })
      expect(outer).toEqual([0, 1])
      expect(inner).toEqual([0, 1, 2])
    } finally {
      stop()
      disposeInner()
    }
  })

  it('allocates property signals only when reads are tracked', async () => {
    const originalHook = (globalThis as { __FICT_DEVTOOLS_HOOK__?: unknown }).__FICT_DEVTOOLS_HOOK__
    const signalRegisters: number[] = []
    ;(
      globalThis as {
        __FICT_DEVTOOLS_HOOK__?: {
          registerSignal: (id: number) => void
          updateSignal: (id: number, value: unknown) => void
          registerComputed: (id: number, value: unknown) => void
          updateComputed: (id: number, value: unknown) => void
          registerEffect: (id: number) => void
          effectRun: (id: number, duration?: number) => void
        }
      }
    ).__FICT_DEVTOOLS_HOOK__ = {
      registerSignal: (id: number) => {
        signalRegisters.push(id)
      },
      updateSignal: (_id: number, _value: unknown) => {},
      registerComputed: (_id: number, _value: unknown) => {},
      updateComputed: (_id: number, _value: unknown) => {},
      registerEffect: (_id: number) => {},
      effectRun: (_id: number, _duration?: number) => {},
    }

    try {
      const [state] = createStore({ foo: 1 })

      // Non-reactive reads should not allocate signal nodes.
      state.foo
      expect(signalRegisters).toHaveLength(0)

      createEffect(() => {
        state.foo
      })

      await tick()
      expect(signalRegisters).toHaveLength(1)
    } finally {
      ;(globalThis as { __FICT_DEVTOOLS_HOOK__?: unknown }).__FICT_DEVTOOLS_HOOK__ = originalHook
    }
  })

  it('tracks ownKeys/for-in when keys change', async () => {
    const [state, setState] = createStore<{ foo?: string; bar?: string }>({ foo: 'a' })
    const seen: string[][] = []

    createEffect(() => {
      seen.push(Object.keys(state))
    })

    await tick()
    expect(seen[seen.length - 1]).toEqual(['foo'])

    setState(s => {
      ;(s as any).bar = 'b'
    })
    await tick()
    expect(seen[seen.length - 1]).toContain('bar')

    setState(s => {
      delete (s as any).foo
    })
    await tick()
    expect(seen[seen.length - 1]).toEqual(['bar'])
  })

  it('tracks ownKeys when key set changes but length stays the same', async () => {
    const [state, setState] = createStore<{ foo?: string; bar?: string }>({ foo: 'a' })
    const seen: string[][] = []

    createEffect(() => {
      seen.push(Object.keys(state))
    })

    await tick()
    expect(seen[seen.length - 1]).toEqual(['foo'])

    setState(s => {
      delete (s as any).foo
      ;(s as any).bar = 'b'
    })
    await tick()

    expect(seen[seen.length - 1]).toEqual(['bar'])
  })

  it('tracks property presence independently from undefined values', async () => {
    const [state, setState] = createStore<{ value?: number }>({ value: undefined })
    const presenceSnapshots: boolean[] = []
    const valueSnapshots: Array<number | undefined> = []

    createEffect(() => {
      presenceSnapshots.push('value' in state)
    })
    createEffect(() => {
      valueSnapshots.push(state.value)
    })

    setState(current => {
      delete current.value
    })
    await tick()
    expect(presenceSnapshots).toEqual([true, false])
    expect(valueSnapshots).toEqual([undefined])

    setState(current => {
      current.value = undefined
    })
    await tick()
    expect(presenceSnapshots).toEqual([true, false, true])
    expect(valueSnapshots).toEqual([undefined])

    setState(current => {
      current.value = 1
    })
    await tick()
    expect(presenceSnapshots).toEqual([true, false, true])
    expect(valueSnapshots).toEqual([undefined, 1])
  })
})

describe('createStore descriptor safety', () => {
  it('returns descriptor-defined read-only nested objects without wrapping', () => {
    const child = { value: 1 }
    const raw: { child?: { value: number } } = {}
    Object.defineProperty(raw, 'child', {
      value: child,
      enumerable: true,
      configurable: false,
      writable: false,
    })

    const [state] = createStore(raw as { child: { value: number } })

    expect(state.child).toBe(child)
    expect(state.child.value).toBe(1)
  })

  it('reacts when Object.defineProperty adds internal store properties', async () => {
    const [state] = createStore<{ value?: number }>({})
    const seen: Array<number | undefined> = []

    createEffect(() => {
      seen.push(state.value)
    })

    await tick()
    expect(seen).toEqual([undefined])

    Object.defineProperty(state, 'value', {
      value: 1,
      enumerable: true,
      configurable: true,
      writable: true,
    })
    await tick()

    expect(seen).toEqual([undefined, 1])
  })

  it('reacts when Object.defineProperty redefines internal store values', async () => {
    const [state] = createStore({ value: 1 })
    const seen: number[] = []

    createEffect(() => {
      seen.push(state.value)
    })

    await tick()
    Object.defineProperty(state, 'value', {
      value: 2,
      enumerable: true,
      configurable: true,
      writable: true,
    })
    await tick()

    expect(seen).toEqual([1, 2])
  })

  it('keeps a caught getter failure subscribed until the property is replaced', () => {
    const error = new Error('not ready')
    const [state] = createStore({
      get value(): undefined {
        throw error
      },
    })
    const seen: unknown[] = []
    const stop = createEffect(() => {
      try {
        seen.push(state.value)
      } catch (err) {
        seen.push(err)
      }
    })
    try {
      batch(() => {
        Object.defineProperty(state, 'value', { value: undefined })
      })
      expect(seen).toEqual([error, undefined])
    } finally {
      stop()
    }
  })

  it('assigns internal store setters without reading throwing getters first', () => {
    const calls: number[] = []
    const raw: { value?: number } = {}
    Object.defineProperty(raw, 'value', {
      enumerable: true,
      configurable: true,
      get() {
        throw new Error('getter should not run')
      },
      set(next: number) {
        calls.push(next)
      },
    })
    const [state] = createStore(raw)

    expect(() => {
      state.value = 1
    }).not.toThrow()
    expect(calls).toEqual([1])
  })

  it('throws for same-value writes to read-only internal store data properties', () => {
    const raw: { value?: number } = {}
    Object.defineProperty(raw, 'value', {
      value: 1,
      enumerable: true,
      configurable: true,
      writable: false,
    })
    const [state] = createStore(raw)

    expect(() => {
      state.value = 1
    }).toThrow(TypeError)
  })

  it('does not notify after failed internal Object.defineProperty mutations', async () => {
    const raw = Object.preventExtensions({}) as { value?: number }
    const [state] = createStore(raw)
    const values: Array<number | undefined> = []
    const keys: string[] = []

    createEffect(() => {
      values.push(state.value)
    })
    createEffect(() => {
      keys.push(Object.keys(state).join(','))
    })

    await tick()
    expect(() => {
      Object.defineProperty(state, 'value', {
        value: 1,
        enumerable: true,
        configurable: true,
        writable: true,
      })
    }).toThrow(TypeError)
    await tick()

    expect(values).toEqual([undefined])
    expect(keys).toEqual([''])
  })

  it('keeps mutable nested internal store objects reactive', async () => {
    const raw = { child: { value: 1 } }
    const [state] = createStore(raw)
    const seen: number[] = []

    expect(state.child).not.toBe(raw.child)

    createEffect(() => {
      seen.push(state.child.value)
    })

    await tick()
    state.child.value = 2
    await tick()

    expect(seen).toEqual([1, 2])
  })
})

describe('createStore reconciliation', () => {
  it('reacts when array length is truncated via direct assignment', async () => {
    const [state, setState] = createStore<{ items: number[] }>({ items: [1, 2, 3] })
    const seen: Array<number | undefined> = []

    createEffect(() => {
      seen.push(state.items[2])
    })

    await tick()
    expect(seen[seen.length - 1]).toBe(3)

    setState(s => {
      s.items.length = 1
    })
    await tick()

    expect(state.items.length).toBe(1)
    expect(seen[seen.length - 1]).toBe(undefined)
  })

  it('handles array shrink when reconciling', async () => {
    const [state, setState] = createStore<{ items: number[] }>({ items: [1, 2, 3, 4, 5] })
    const seen: number[][] = []

    createEffect(() => {
      seen.push([...state.items])
    })

    await tick()
    expect(seen[seen.length - 1]).toEqual([1, 2, 3, 4, 5])

    // Shrink the array
    setState(() => ({ items: [1, 2] }))
    await tick()
    expect(seen[seen.length - 1]).toEqual([1, 2])
    expect(state.items.length).toBe(2)
  })

  it('handles array expand when reconciling', async () => {
    const [state, setState] = createStore<{ items: number[] }>({ items: [1, 2] })
    const seen: number[][] = []

    createEffect(() => {
      seen.push([...state.items])
    })

    await tick()
    expect(seen[seen.length - 1]).toEqual([1, 2])

    // Expand the array
    setState(() => ({ items: [1, 2, 3, 4, 5] }))
    await tick()
    expect(seen[seen.length - 1]).toEqual([1, 2, 3, 4, 5])
    expect(state.items.length).toBe(5)
  })

  it('handles array element updates during reconciliation', async () => {
    const [state, setState] = createStore<{ items: number[] }>({ items: [1, 2, 3] })
    const seen: number[][] = []

    createEffect(() => {
      seen.push([...state.items])
    })

    await tick()
    expect(seen[seen.length - 1]).toEqual([1, 2, 3])

    // Update middle element
    setState(() => ({ items: [1, 99, 3] }))
    await tick()
    expect(seen[seen.length - 1]).toEqual([1, 99, 3])
  })

  it('allows replacing nested objects with primitives', async () => {
    const [state, setState] = createStore<{ value: { nested: number } | number }>({
      value: { nested: 42 },
    })
    let observedValue: any

    createEffect(() => {
      observedValue = state.value
    })

    await tick()
    expect((observedValue as any).nested).toBe(42)

    // Replace nested object with primitive value
    setState(() => ({ value: 100 }))
    await tick()
    expect(state.value).toBe(100)
  })

  it('throws when replacing store with primitive', () => {
    const [, setState] = createStore<{ value: number }>({ value: 1 })

    expect(() => setState(() => 1 as any)).toThrow(
      '[Fict] Cannot replace store with primitive value',
    )
  })

  it('preserves explicit undefined keys during reconciliation', async () => {
    const [state, setState] = createStore<{ foo?: number }>({ foo: 1 })
    const hasFooSnapshots: boolean[] = []

    createEffect(() => {
      hasFooSnapshots.push('foo' in state)
      state.foo
    })

    await tick()
    expect(hasFooSnapshots[hasFooSnapshots.length - 1]).toBe(true)

    setState(() => ({ foo: undefined }))
    await tick()

    expect('foo' in state).toBe(true)
    expect(Object.keys(state)).toEqual(['foo'])
    expect(state.foo).toBeUndefined()
    expect(hasFooSnapshots[hasFooSnapshots.length - 1]).toBe(true)
  })

  it('reconciles enumerable symbol keys', async () => {
    const sym = Symbol('value')
    const [state, setState] = createStore<Record<string | symbol, unknown>>({
      [sym]: 1,
      a: 1,
    })
    const seen: unknown[] = []

    createEffect(() => {
      seen.push(state[sym])
    })

    await tick()
    expect(seen[seen.length - 1]).toBe(1)

    setState(() => ({ [sym]: 2, a: 2 }))
    await tick()

    expect(state[sym]).toBe(2)
    expect(seen[seen.length - 1]).toBe(2)
    expect(Reflect.ownKeys(state)).toEqual(['a', sym])

    setState(() => ({ a: 3 }))
    await tick()

    expect(sym in state).toBe(false)
    expect(state[sym]).toBeUndefined()
    expect(seen[seen.length - 1]).toBeUndefined()
  })

  it('reconciles nested enumerable symbol keys', async () => {
    const sym = Symbol('nested')
    const [state, setState] = createStore<{ box: Record<string | symbol, unknown> }>({
      box: { [sym]: 1, label: 'a' },
    })

    setState(() => ({ box: { [sym]: 2, label: 'a' } }))
    await tick()

    expect(state.box[sym]).toBe(2)
    expect(Reflect.ownKeys(state.box)).toEqual(['label', sym])
  })

  it('does not retrigger nested subscribers for structurally equal object updates', async () => {
    const [state, setState] = createStore<{ user: { name: string; profile: { age: number } } }>({
      user: { name: 'Ada', profile: { age: 30 } },
    })
    let runs = 0

    createEffect(() => {
      state.user.profile.age
      runs += 1
    })

    await tick()
    expect(runs).toBe(1)

    setState(() => ({ user: { name: 'Ada', profile: { age: 30 } } }))
    await tick()
    expect(runs).toBe(1)
  })

  it('keeps nested subscriptions precise during object reconciliation', async () => {
    const [state, setState] = createStore<{ user: { name: string; profile: { age: number } } }>({
      user: { name: 'Ada', profile: { age: 30 } },
    })
    let nameRuns = 0
    let ageRuns = 0

    createEffect(() => {
      state.user.name
      nameRuns += 1
    })
    createEffect(() => {
      state.user.profile.age
      ageRuns += 1
    })

    await tick()
    expect(nameRuns).toBe(1)
    expect(ageRuns).toBe(1)

    setState(() => ({ user: { name: 'Grace', profile: { age: 30 } } }))
    await tick()
    expect(nameRuns).toBe(2)
    expect(ageRuns).toBe(1)
  })
})

it('preserves signed zero across store reconciliation and list item replacement', () => {
  const [state, update] = createStore({ value: 0 })
  const [read, write] = createDiffingSignal({ value: 0 })
  const storeValues: number[] = []
  const rowValues: number[] = []
  const stopStore = createEffect(() => {
    storeValues.push(state.value)
  })
  const stopRow = createEffect(() => {
    rowValues.push(read().value)
  })
  try {
    for (const value of [-0, 0, NaN, NaN]) {
      update(() => ({ value }))
      batch(() => write({ value }))
    }
    expect(storeValues).toEqual([0, -0, 0, NaN])
    expect(rowValues).toEqual(storeValues)
  } finally {
    stopStore()
    stopRow()
  }
})

describe('createDiffingSignal reactivity', () => {
  it('tracks key iteration updates', async () => {
    const [read, write] = createDiffingSignal<{ foo?: number; bar?: number }>({ foo: 1 })
    const seen: string[][] = []

    createEffect(() => {
      seen.push(Object.keys(read()))
    })

    await tick()
    expect(seen[seen.length - 1]).toEqual(['foo'])

    write({ foo: 1, bar: 2 })
    await tick()
    expect(seen[seen.length - 1]).toContain('bar')
  })

  it('tracks key iteration updates when key set changes with same length', async () => {
    const [read, write] = createDiffingSignal<{ foo?: number; bar?: number }>({ foo: 1 })
    const seen: string[][] = []

    createEffect(() => {
      seen.push(Object.keys(read()))
    })

    await tick()
    expect(seen[seen.length - 1]).toEqual(['foo'])

    write({ bar: 2 })
    await tick()
    expect(seen[seen.length - 1]).toEqual(['bar'])
  })

  it('tracks "in" checks for key presence', async () => {
    const [read, write] = createDiffingSignal<{ foo?: number; bar?: number }>({ foo: 1 })
    const seen: boolean[] = []

    createEffect(() => {
      seen.push('bar' in read())
    })

    await tick()
    expect(seen[seen.length - 1]).toBe(false)

    write({ foo: 1, bar: 2 })
    await tick()
    expect(seen[seen.length - 1]).toBe(true)
  })

  it('tracks "in" checks when undefined keys are added or removed', async () => {
    const [read, write] = createDiffingSignal<{ x?: undefined }>({})
    const seen: boolean[] = []

    createEffect(() => {
      seen.push('x' in read())
    })

    await tick()
    expect(seen).toEqual([false])

    write({ x: undefined })
    await tick()
    expect(seen).toEqual([false, true])

    write({})
    await tick()
    expect(seen).toEqual([false, true, false])
  })

  it('tracks descriptor checks when undefined keys are added or removed', async () => {
    const [read, write] = createDiffingSignal<{ x?: undefined }>({ x: undefined })
    const seen: boolean[] = []

    createEffect(() => {
      seen.push(Boolean(Object.getOwnPropertyDescriptor(read(), 'x')))
    })

    await tick()
    expect(seen).toEqual([true])

    write({})
    await tick()
    expect(seen).toEqual([true, false])

    write({ x: undefined })
    await tick()
    expect(seen).toEqual([true, false, true])
  })

  it('tracks Object.hasOwn checks when undefined keys are added or removed', async () => {
    const [read, write] = createDiffingSignal<{ x?: undefined }>({})
    const seen: boolean[] = []

    createEffect(() => {
      seen.push(Object.hasOwn(read(), 'x'))
    })

    await tick()
    expect(seen).toEqual([false])

    write({ x: undefined })
    await tick()
    expect(seen).toEqual([false, true])

    write({})
    await tick()
    expect(seen).toEqual([false, true, false])
  })

  it('does not execute own getters during presence and descriptor reflection', () => {
    let calls = 0
    const source = {} as { x: number }
    Object.defineProperty(source, 'x', {
      get() {
        calls += 1
        return 1
      },
      enumerable: true,
      configurable: true,
    })
    const [read] = createDiffingSignal(source)

    expect(Object.keys(read())).toEqual(['x'])
    expect('x' in read()).toBe(true)
    expect(Object.hasOwn(read(), 'x')).toBe(true)
    const descriptor = Object.getOwnPropertyDescriptor(read(), 'x')

    expect(typeof descriptor?.get).toBe('function')
    expect(calls).toBe(0)
    expect(read().x).toBe(1)
    expect(calls).toBe(1)
  })

  it('does not throw while reflecting over throwing getters', () => {
    const source = {} as { x: number }
    Object.defineProperty(source, 'x', {
      get() {
        throw new Error('boom')
      },
      enumerable: true,
      configurable: true,
    })
    const [read] = createDiffingSignal(source)

    expect(() => Object.keys(read())).not.toThrow()
    expect(() => 'x' in read()).not.toThrow()
    expect(() => Object.hasOwn(read(), 'x')).not.toThrow()
    expect(() => Object.getOwnPropertyDescriptor(read(), 'x')).not.toThrow()
    expect(() => read().x).toThrow('boom')
  })

  it('does not execute inherited getters during presence reflection', () => {
    let calls = 0
    const proto = {} as { x: number }
    Object.defineProperty(proto, 'x', {
      get() {
        calls += 1
        return 1
      },
      enumerable: true,
      configurable: true,
    })
    const source = Object.create(proto) as { x: number }
    const [read] = createDiffingSignal(source)

    expect('x' in read()).toBe(true)
    expect(Object.hasOwn(read(), 'x')).toBe(false)
    expect(Object.getOwnPropertyDescriptor(read(), 'x')).toBeUndefined()
    expect(Object.keys(read())).toEqual([])
    expect(calls).toBe(0)
    expect(read().x).toBe(1)
    expect(calls).toBe(1)
  })

  it('updates reflection subscribers without executing accessors', async () => {
    let calls = 0
    const first = {} as { x?: number }
    Object.defineProperty(first, 'x', {
      get() {
        calls += 1
        return 1
      },
      enumerable: true,
      configurable: true,
    })
    const [read, write] = createDiffingSignal(first)
    const seen: string[] = []

    createEffect(() => {
      seen.push(`${'x' in read()}:${Object.keys(read()).join(',')}`)
    })

    await tick()
    expect(seen).toEqual(['true:x'])
    expect(calls).toBe(0)

    write({})
    await tick()

    expect(seen).toEqual(['true:x', 'false:'])
    expect(calls).toBe(0)
  })

  it('tracks enumerable true-to-false descriptor changes', async () => {
    const first = {} as Record<string, number>
    Object.defineProperty(first, 'x', {
      value: 1,
      enumerable: true,
      configurable: true,
      writable: true,
    })
    const second = {} as Record<string, number>
    Object.defineProperty(second, 'x', {
      value: 1,
      enumerable: false,
      configurable: true,
      writable: true,
    })
    const [read, write] = createDiffingSignal(first)
    const seen: string[][] = []

    createEffect(() => {
      seen.push(Object.keys(read()))
    })

    await tick()
    expect(seen).toEqual([['x']])

    write(second)
    await tick()

    expect(seen).toEqual([['x'], []])
  })

  it('tracks enumerable false-to-true descriptor changes', async () => {
    const first = {} as Record<string, number>
    Object.defineProperty(first, 'x', {
      value: 1,
      enumerable: false,
      configurable: true,
      writable: true,
    })
    const second = {} as Record<string, number>
    Object.defineProperty(second, 'x', {
      value: 1,
      enumerable: true,
      configurable: true,
      writable: true,
    })
    const [read, write] = createDiffingSignal(first)
    const seen: string[][] = []

    createEffect(() => {
      seen.push(Object.keys(read()))
    })

    await tick()
    expect(seen).toEqual([[]])

    write(second)
    await tick()

    expect(seen).toEqual([[], ['x']])
  })

  it('tracks data-to-accessor descriptor changes with the same value', async () => {
    const first = {} as Record<string, number>
    Object.defineProperty(first, 'x', {
      value: 1,
      enumerable: true,
      configurable: true,
      writable: true,
    })
    const second = {} as Record<string, number>
    Object.defineProperty(second, 'x', {
      get() {
        return 1
      },
      enumerable: true,
      configurable: true,
    })
    const [read, write] = createDiffingSignal(first)
    const seen: string[] = []

    createEffect(() => {
      const descriptor = Object.getOwnPropertyDescriptor(read(), 'x')
      seen.push(descriptor && 'get' in descriptor ? 'accessor' : 'data')
    })

    await tick()
    expect(seen).toEqual(['data'])

    write(second)
    await tick()

    expect(seen).toEqual(['data', 'accessor'])
  })

  it('tracks writable and configurable descriptor changes', async () => {
    const first = {} as Record<string, number>
    Object.defineProperty(first, 'x', {
      value: 1,
      enumerable: true,
      configurable: true,
      writable: true,
    })
    const second = {} as Record<string, number>
    Object.defineProperty(second, 'x', {
      value: 1,
      enumerable: true,
      configurable: false,
      writable: false,
    })
    const [read, write] = createDiffingSignal(first)
    const seen: Array<{ configurable: boolean | undefined; writable: boolean }> = []

    createEffect(() => {
      const descriptor = Object.getOwnPropertyDescriptor(read(), 'x')!
      seen.push({
        configurable: descriptor.configurable,
        writable: Boolean('writable' in descriptor && descriptor.writable),
      })
    })

    await tick()
    expect(seen).toEqual([{ configurable: true, writable: true }])

    write(second)
    await tick()

    expect(seen).toEqual([
      { configurable: true, writable: true },
      { configurable: true, writable: false },
    ])
  })

  it('notifies iterate subscribers for same-reference writes', async () => {
    const value: { foo?: number; bar?: number } = { foo: 1 }
    const [read, write] = createDiffingSignal(value)
    const seen: string[][] = []

    createEffect(() => {
      seen.push(Object.keys(read()))
    })

    await tick()
    expect(seen[seen.length - 1]).toEqual(['foo'])

    delete value.foo
    value.bar = 2
    write(value)
    await tick()

    expect(seen[seen.length - 1]).toEqual(['bar'])
  })

  it('notifies presence subscribers for same-reference writes', async () => {
    const value: { x?: undefined } = {}
    const [read, write] = createDiffingSignal(value)
    const inSeen: boolean[] = []
    const descriptorSeen: boolean[] = []

    createEffect(() => {
      inSeen.push('x' in read())
    })
    createEffect(() => {
      descriptorSeen.push(Boolean(Object.getOwnPropertyDescriptor(read(), 'x')))
    })

    await tick()
    expect(inSeen).toEqual([false])
    expect(descriptorSeen).toEqual([false])

    value.x = undefined
    write(value)
    await tick()
    expect(inSeen).toEqual([false, true])
    expect(descriptorSeen).toEqual([false, true])

    delete value.x
    write(value)
    await tick()
    expect(inSeen).toEqual([false, true, false])
    expect(descriptorSeen).toEqual([false, true, false])
  })

  it('notifies iterate subscribers for same-reference descriptor changes', async () => {
    const value = {} as Record<string, number>
    Object.defineProperty(value, 'x', {
      value: 1,
      enumerable: true,
      configurable: true,
      writable: true,
    })
    const [read, write] = createDiffingSignal(value)
    const seen: string[][] = []

    createEffect(() => {
      seen.push(Object.keys(read()))
    })

    await tick()
    expect(seen).toEqual([['x']])

    Object.defineProperty(value, 'x', {
      value: 1,
      enumerable: false,
      configurable: true,
      writable: true,
    })
    write(value)
    await tick()

    expect(seen).toEqual([['x'], []])
  })

  it('continues to track ordinary value changes', async () => {
    const [read, write] = createDiffingSignal({ x: 1 })
    const seen: number[] = []

    createEffect(() => {
      seen.push(read().x)
    })

    await tick()
    expect(seen).toEqual([1])

    write({ x: 2 })
    await tick()

    expect(seen).toEqual([1, 2])
  })

  it('tracks ownKeys order changes for same-reference writes', async () => {
    const value: { a?: number; b?: number } = { a: 1, b: 2 }
    const [read, write] = createDiffingSignal(value)
    const seen: string[][] = []

    createEffect(() => {
      seen.push(Object.keys(read()))
    })

    await tick()
    expect(seen[seen.length - 1]).toEqual(['a', 'b'])

    delete value.a
    value.a = 1
    write(value)
    await tick()

    expect(seen[seen.length - 1]).toEqual(['b', 'a'])
  })

  it('tracks ownKeys order changes for new references with same key set', async () => {
    const [read, write] = createDiffingSignal<{ a: number; b: number }>({ a: 1, b: 2 })
    const seen: string[][] = []

    createEffect(() => {
      seen.push(Object.keys(read()))
    })

    await tick()
    expect(seen[seen.length - 1]).toEqual(['a', 'b'])

    write({ b: 2, a: 1 })
    await tick()

    expect(seen[seen.length - 1]).toEqual(['b', 'a'])
  })

  it('forwards prototype reflection for class instances', () => {
    class Box {
      value = 1
    }

    const [read] = createDiffingSignal(new Box())

    expect(read()).toBeInstanceOf(Box)
    expect(Object.getPrototypeOf(read())).toBe(Box.prototype)
  })

  it('updates prototype subscribers when the instance prototype changes', async () => {
    class Box {
      value = 1
    }
    class OtherBox {
      value = 2
    }

    const [read, write] = createDiffingSignal<Box | OtherBox>(new Box())
    const seen: boolean[] = []

    createEffect(() => {
      seen.push(read() instanceof Box)
    })

    await tick()
    expect(seen).toEqual([true])

    write(new OtherBox())
    await tick()

    expect(seen).toEqual([true, false])
    expect(read()).toBeInstanceOf(OtherBox)
    expect(Object.getPrototypeOf(read())).toBe(OtherBox.prototype)
  })

  it('binds class prototype methods to preserve private brands', async () => {
    class Box {
      #value: number

      constructor(value: number) {
        this.#value = value
      }

      read() {
        return this.#value
      }
    }

    const [read, write] = createDiffingSignal(new Box(1))
    const seen: number[] = []

    createEffect(() => {
      seen.push(read().read())
    })

    await tick()
    expect(seen).toEqual([1])

    write(new Box(2))
    await tick()

    expect(seen).toEqual([1, 2])
    expect(read().read()).toBe(2)
    expect(read().read).toBe(read().read)
  })

  it('preserves null-prototype reflection', () => {
    const source = Object.create(null) as { x: number }
    source.x = 1
    const [read] = createDiffingSignal(source)

    expect(Object.getPrototypeOf(read())).toBe(null)
    expect('toString' in read()).toBe(false)
    expect(read().x).toBe(1)
  })

  it('keeps plain object methods proxy-bound for property tracking', async () => {
    const readX = function (this: { x: number }) {
      return this.x
    }
    const [read, write] = createDiffingSignal({ x: 1, read: readX })
    const seen: number[] = []

    createEffect(() => {
      seen.push(read().read())
    })

    await tick()
    expect(seen).toEqual([1])

    write({ x: 2, read: readX })
    await tick()

    expect(seen).toEqual([1, 2])
  })

  it('keeps array prototype methods callable through the proxy', () => {
    const [read] = createDiffingSignal([1, 2, 3])

    expect(read().slice(1)).toEqual([2, 3])
  })

  it('normalizes non-configurable descriptors to satisfy proxy invariants', () => {
    const source = {} as Record<string, number>
    Object.defineProperty(source, 'locked', {
      value: 1,
      enumerable: true,
      configurable: false,
      writable: false,
    })
    const [read] = createDiffingSignal(source)

    expect(() => Object.getOwnPropertyDescriptor(read(), 'locked')).not.toThrow()
    const descriptor = Object.getOwnPropertyDescriptor(read(), 'locked')
    expect(descriptor?.configurable).toBe(true)
    expect(descriptor?.enumerable).toBe(true)
    expect(descriptor?.value).toBe(1)
  })

  it('throws on direct proxy writes in dev mode', () => {
    const [read] = createDiffingSignal<{ foo?: number }>({ foo: 1 })
    expect(() => {
      ;(read() as any).foo = 2
    }).toThrow('[Fict] Cannot set "foo" on a diffing signal proxy directly.')
  })
})

describe('createStore collections and internal-slot objects', () => {
  it('keeps detached collection methods and chained results on their own proxy', () => {
    const raw = new Map<object, unknown>()
    const [map] = createStore(raw)
    const [other] = createStore(new Map<object, unknown>())
    const [set] = createStore(new Set<object>())
    const [weakMap] = createStore(new WeakMap<object, number>())
    const [weakSet] = createStore(new WeakSet<object>())
    const key = {}
    const insert = map.set
    const lookup = map.get
    const add = set.add
    expect(other.set(key, 1)).toBe(other)
    expect(insert(key, raw)).toBe(map)
    expect(lookup(key)).toBe(map)
    expect(other.get(key)).toBe(1)
    expect(add(key)).toBe(set)
    expect(set.has(key)).toBe(true)
    expect(weakMap.set(key, 2)).toBe(weakMap)
    expect(weakMap.get(key)).toBe(2)
    expect(weakSet.add(key)).toBe(weakSet)
    expect(weakSet.has(key)).toBe(true)
    expect(createStore(raw)[0]).toBe(map)
    expect(unwrapStore(map)).toBe(raw)
  })

  it('reads and mutates a stored Map without crashing', () => {
    const [store] = createStore({ m: new Map<string, number>([['a', 1]]) })

    expect(store.m.size).toBe(1)
    expect(store.m.get('a')).toBe(1)
    expect(store.m.has('a')).toBe(true)

    store.m.set('b', 2)
    expect(store.m.get('b')).toBe(2)
    expect(store.m.size).toBe(2)

    expect(store.m.delete('a')).toBe(true)
    expect(store.m.size).toBe(1)
  })

  it('reads and mutates a stored Set without crashing', () => {
    const [store] = createStore({ s: new Set<number>([1]) })

    expect(store.s.size).toBe(1)
    store.s.add(2)
    expect(store.s.has(2)).toBe(true)
    expect(Array.from(store.s)).toEqual([1, 2])
  })

  it('notifies collection readers on mutation', async () => {
    const [store] = createStore({ m: new Map<string, number>([['a', 1]]) })
    const sizes: number[] = []

    createEffect(() => {
      sizes.push(store.m.size)
    })

    store.m.set('b', 2)
    await tick()
    expect(sizes).toEqual([1, 2])

    // delete() that removes nothing must not notify
    store.m.delete('missing')
    await tick()
    expect(sizes).toEqual([1, 2])

    store.m.clear()
    await tick()
    expect(sizes).toEqual([1, 2, 0])
  })

  it('notifies iteration readers of a stored Set', async () => {
    const [store] = createStore({ s: new Set<number>([1]) })
    const snapshots: number[][] = []

    createEffect(() => {
      snapshots.push(Array.from(store.s))
    })

    store.s.add(2)
    await tick()
    expect(snapshots).toEqual([[1], [1, 2]])
  })

  it('returns internal-slot objects raw and keeps their methods working', async () => {
    const [store] = createStore({ d: new Date(0), r: /abc/g })

    expect(store.d.getTime()).toBe(0)
    expect(store.r.test('abc')).toBe(true)

    const times: number[] = []
    createEffect(() => {
      times.push(store.d.getTime())
    })

    store.d = new Date(1000)
    await tick()
    expect(times).toEqual([0, 1000])
  })

  it('returns platform objects with branded accessors raw', async () => {
    const [store] = createStore({
      url: new URL('https://example.com/a?x=1'),
      params: new URLSearchParams('a=1'),
    })

    expect(store.url.href).toBe('https://example.com/a?x=1')
    expect(store.url.toString()).toBe('https://example.com/a?x=1')
    expect(store.params.size).toBe(1)
    expect(store.params.get('a')).toBe('1')

    const hrefs: string[] = []
    createEffect(() => {
      hrefs.push(store.url.href)
    })

    store.url = new URL('https://example.com/b')
    await tick()
    expect(hrefs).toEqual(['https://example.com/a?x=1', 'https://example.com/b'])
  })
})
