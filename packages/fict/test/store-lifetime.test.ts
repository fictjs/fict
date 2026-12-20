/// <reference lib="es2021.weakref" />

import { batch, createEffect, createRoot, untrack } from '@fictjs/runtime'
import { effectScope } from '@fictjs/runtime/advanced'
import { describe, expect, it, vi } from 'vitest'

import { $store } from '../src/store'

describe('$store subscription lifetime', () => {
  it('keeps string and symbol bindings when another method is read during promotion', () => {
    const key = Symbol('read')
    const first = () => 1
    const second = () => 2
    const state = $store({ first, second, [key]: first })
    const initial = state.first
    let symbolRead: typeof first | undefined
    Object.defineProperty(second, 'length', {
      get() {
        symbolRead = state[key]
        return 0
      },
    })
    const next = state.second
    expect(state.first).toBe(initial)
    expect(state.second).toBe(next)
    expect(state[key]).toBe(symbolRead)
    expect(state[key]).not.toBe(initial)
    state.first = second
    expect(state.first()).toBe(2)
    expect(state.first).not.toBe(initial)
    Reflect.deleteProperty(state, 'second')
    expect(state[key]).toBe(symbolRead)
    state.second = second
    expect(state.second).not.toBe(next)
  })

  it('keeps the method already returned by a reentrant bind', () => {
    function read(this: { name: string }) {
      return this.name
    }
    const state = $store({ name: 'record', read })
    let nested: typeof read | undefined
    let entered = false
    Object.defineProperty(read, 'length', {
      get() {
        if (!entered) {
          entered = true
          nested = state.read
        }
        return 0
      },
    })
    const first = state.read
    expect(first === nested).toBe(true)
    expect(state.read).toBe(first)
    expect(first.call({ name: 'different' })).toBe('record')
  })

  it('does not overwrite a replacement bound during an earlier bind', () => {
    const read = () => 'old'
    const state = $store({ read })
    let replacement: typeof read | undefined
    Object.defineProperty(read, 'name', {
      get() {
        state.read = () => 'new'
        replacement = state.read
        return 'read'
      },
    })
    const previous = state.read
    expect(previous()).toBe('old')
    expect(state.read === replacement).toBe(true)
    expect(state.read()).toBe('new')
  })

  it('keeps cached methods and fallback receivers specific to each store', () => {
    function read(this: { name: string }) {
      return this.name
    }
    const parent = $store({
      name: 'parent',
      read,
      get receiver() {
        return this.name
      },
    })
    const childRaw = Object.create(parent) as typeof parent
    Object.defineProperty(childRaw, 'name', { value: 'child', writable: true })
    const child = $store(childRaw)
    const other = $store({ name: 'other', read })
    const childRead = child.read
    const otherRead = other.read
    const parentRead = parent.read
    expect([parentRead, childRead, otherRead].map(fn => fn.call({ name: 'unbound' }))).toEqual([
      'parent',
      'child',
      'other',
    ])
    expect(Reflect.get(child, 'receiver', null)).toBe('child')
    expect(Reflect.get(parent, 'receiver', undefined)).toBe('parent')
    expect(Reflect.get(child, 'receiver', other)).toBe('other')
    expect(Reflect.get(child, 'read', other)).toBe(read)
    expect($store(childRaw)).toBe(child)
    expect($store(child)).toBe(child)
    expect(child.read).toBe(childRead)
    expect(parent.read).toBe(parentRead)
    expect(other.read).toBe(otherRead)
  })

  it('keeps the first cached store when a prototype check wraps the same record', () => {
    let nested: { value: number } | undefined
    let entered = false
    const raw = new Proxy(
      { value: 1 },
      {
        getPrototypeOf(target) {
          if (!entered) {
            entered = true
            nested = $store(raw)
          }
          return Reflect.getPrototypeOf(target)
        },
      },
    )
    const state = $store(raw)
    expect(nested).toBe(state)
    expect($store(state)).toBe(state)
    state.value++
    expect(nested?.value).toBe(2)
  })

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
    const state = $store(raw)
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

  it('creates dependencies only for subscribers and releases the final reader', () => {
    const registerSignal = vi.fn()
    const disposeSignal = vi.fn()
    const global = globalThis as typeof globalThis & { __FICT_DEVTOOLS_HOOK__?: unknown }
    const previous = global.__FICT_DEVTOOLS_HOOK__
    global.__FICT_DEVTOOLS_HOOK__ = { registerSignal, disposeSignal }
    const state = $store<Record<string, number>>({ value: 1 })
    const read = () => {
      void state.value
      void ('value' in state)
      Object.getOwnPropertyDescriptor(state, 'value')
      Reflect.ownKeys(state)
    }
    try {
      read()
      untrack(read)
      effectScope(read)()
      expect(registerSignal).not.toHaveBeenCalled()
      const a = createEffect(read)
      const b = createEffect(read)
      expect(registerSignal).toHaveBeenCalledTimes(4)
      a()
      expect(disposeSignal).not.toHaveBeenCalled()
      b()
      expect(disposeSignal).toHaveBeenCalledTimes(4)

      delete state.value
      const seen: unknown[] = []
      const stop = createEffect(() => {
        read()
        seen.push(
          state.value,
          'value' in state,
          Object.getOwnPropertyDescriptor(state, 'value')?.value,
        )
      })
      batch(() => {
        state.value = 3
      })
      stop()
      expect(seen).toEqual([undefined, false, undefined, 3, true, 3])
      expect(registerSignal).toHaveBeenCalledTimes(8)
      expect(disposeSignal).toHaveBeenCalledTimes(8)
    } finally {
      global.__FICT_DEVTOOLS_HOOK__ = previous
    }
  })

  const collect = (globalThis as typeof globalThis & { gc?: () => void }).gc
  it.skipIf(!collect).each([false, true])(
    'forgets methods after sparse truncation (additional bound method: %s)',
    async additional => {
      const { ref, state } = (() => {
        const method = () => 3
        const raw: Array<() => number> = []
        raw[100_000] = method
        const state = $store(raw)
        expect(state[100_000]!()).toBe(3)
        const pop = additional ? state.pop : undefined
        state.length = 0
        if (additional) expect(state.pop).toBe(pop)
        return { ref: new WeakRef(method), state }
      })()
      for (let attempt = 0; attempt < 4; attempt++) {
        await new Promise(resolve => setTimeout(resolve, 0))
        collect!()
      }
      expect(ref.deref()).toBeUndefined()
      expect(state.length).toBe(0)
    },
  )

  it.skipIf(!collect)('releases overwritten values after their last reader detaches', async () => {
    const { ref, state } = (() => {
      const item = { value: 1 }
      const state = $store({ item })
      const stop = createEffect(() => {
        void state.item
      })
      stop()
      state.item = { value: 2 }
      return { ref: new WeakRef(item), state }
    })()
    for (let attempt = 0; attempt < 4; attempt++) {
      await new Promise(resolve => setTimeout(resolve, 0))
      collect!()
    }
    expect(ref.deref()).toBeUndefined()
    expect(state.item.value).toBe(2)
  })
})
