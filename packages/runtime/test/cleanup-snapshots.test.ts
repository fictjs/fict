/// <reference lib="es2021.weakref" />

import { describe, expect, it } from 'vitest'

import { createSignal } from '../src/advanced'
import { batch, createEffect, createMemo, createRoot, onCleanup, untrack } from '../src/index'

describe('cleanup snapshots', () => {
  it.each(['signal', 'memo'])(
    'keeps the committed %s snapshot across multiple writers in one flush',
    kind => {
      const source = createSignal(0)
      const trigger = createSignal(0)
      const read = kind === 'memo' ? createMemo(() => source() * 2) : source
      const cleanups: number[] = []
      const owner = createRoot(() => {
        for (const offset of [1, 2]) {
          createEffect(() => {
            const tick = trigger()
            if (!tick) return
            source(2 * (tick - 1) + offset)
            untrack(read)
          })
        }
        createEffect(() => {
          read()
          onCleanup(() => {
            cleanups.push(read())
          })
        })
      })
      try {
        batch(() => trigger(1))
        batch(() => trigger(2))
        expect(cleanups).toEqual([0, kind === 'memo' ? 4 : 2])
      } finally {
        owner.dispose()
      }
    },
  )

  it.each(['signal', 'memo'])(
    'preserves the previous %s value after an eager read before flush',
    async kind => {
      const source = createSignal(0)
      const read = kind === 'memo' ? createMemo(() => source() * 2) : source
      const cleanups: number[] = []
      const owner = createRoot(() => {
        createEffect(() => {
          read()
          onCleanup(() => {
            cleanups.push(read())
          })
        })
      })
      try {
        source(1)
        expect(read()).toBe(kind === 'memo' ? 2 : 1)
        source(2)
        expect(read()).toBe(kind === 'memo' ? 4 : 2)
        await Promise.resolve()
        expect(cleanups).toEqual([0])
      } finally {
        owner.dispose()
      }
    },
  )

  it('computes a memo that nothing else has read from the values before the change', () => {
    const source = createSignal(1)
    const evaluated: number[] = []
    const doubled = createMemo(() => {
      evaluated.push(source())
      return source() * 2
    })
    const label = createMemo(() => `n${doubled()}`)
    const cleanups: string[] = []
    const seen: number[] = []
    const owner = createRoot(() => {
      for (const name of ['a', 'b']) {
        createEffect(() => {
          source()
          onCleanup(() => {
            cleanups.push(name + label())
          })
        })
      }
    })
    try {
      batch(() => source(2))
      expect(cleanups.splice(0)).toEqual(['an2', 'bn2'])
      batch(() => source(3))
      expect(cleanups.splice(0)).toEqual(['an4', 'bn4'])
      // Cleanups of one flush share the result.
      expect(evaluated.splice(0)).toEqual([1, 2])
      // Their reads must not freeze the memo.
      createRoot(() => createEffect(() => void seen.push(doubled())))
      batch(() => source(4))
      expect(seen).toEqual([6, 8])
      expect(label()).toBe('n8')
      expect(cleanups).toEqual(['an6', 'bn6'])
      expect(evaluated).toEqual([3, 4])
    } finally {
      owner.dispose()
    }
  })

  it('reads the first value of a memo that failed before', () => {
    const source = createSignal(0)
    const checked = createMemo(() => {
      if (!source()) throw new Error('empty')
      return `n${source()}`
    })
    const cleanups: string[] = []
    const owner = createRoot(() => {
      createEffect(() => {
        try {
          checked()
        } catch {
          // Shows a fallback until there is a value.
        }
      })
      createEffect(() => {
        source()
        onCleanup(() => {
          cleanups.push(checked())
        })
      })
    })
    try {
      batch(() => source(1))
      batch(() => source(2))
      expect(cleanups).toEqual(['n1', 'n1'])
    } finally {
      owner.dispose()
    }
  })

  it('does not roll back an unrelated imperative read during pending cleanup', async () => {
    const source = createSignal(0)
    const trigger = createSignal(0)
    const cleanups: number[] = []
    const owner = createRoot(() => {
      createEffect(() => {
        trigger()
        onCleanup(() => {
          cleanups.push(source())
        })
      })
    })
    try {
      trigger(1)
      source(1)
      expect(source()).toBe(1)
      await Promise.resolve()
      expect(cleanups).toEqual([1])
    } finally {
      owner.dispose()
    }
  })

  const collect = (globalThis as typeof globalThis & { gc?: () => void }).gc

  it.skipIf(!collect).each(['idle', 'batch', 'pending', 'same turn', 'detached'])(
    'releases the previous %s signal value without another read',
    async kind => {
      const replace = () => {
        const value = { bytes: new Uint8Array(1024 * 1024) }
        const source = createSignal<object | null>(value)
        const trigger = createSignal(0)
        const cleanups: boolean[] = []
        const stop = createEffect(() => {
          trigger()
          if (kind === 'detached') {
            source()
          } else {
            onCleanup(() => {
              cleanups.push(source() !== null)
            })
          }
        })
        if (kind === 'batch') {
          batch(() => {
            source(null)
            trigger(1)
          })
        } else {
          if (kind === 'pending') trigger(1)
          source(null)
          if (kind === 'same turn') trigger(1)
          if (kind === 'detached') stop()
        }
        return { source, reference: new WeakRef(value), cleanups, stop }
      }
      const { source, reference, cleanups, stop } = replace()
      try {
        for (let i = 0; i < 4; i++) {
          await new Promise(resolve => setTimeout(resolve, 0))
          collect!()
        }
        if (kind !== 'idle' && kind !== 'detached') expect(cleanups).toEqual([true])
        expect(reference.deref() === undefined).toBe(true)
        expect(source()).toBeNull()
      } finally {
        stop()
      }
    },
  )

  it('still compares pending writes against the committed object on demand', () => {
    const original = { id: 1 }
    const seen: number[][] = []
    const source = createSignal(original, {
      equals(a, b) {
        seen.push([a.id, b.id])
        return a.id === b.id
      },
    })
    source({ id: 2 })
    source({ id: 1 })
    expect(seen).toEqual([
      [1, 2],
      [2, 1],
    ])
    expect(source()).toBe(original)
    expect(seen).toHaveLength(3)
  })

  it('keeps subscribers that attach before idle values are released', async () => {
    const left = createSignal({ id: 0 })
    const right = createSignal({ id: 0 })
    const pairs: number[][] = []
    const cleanups: number[][] = []
    left({ id: 1 })
    right({ id: 1 })
    right()
    right({ id: 2 })
    const stop = createEffect(() => {
      pairs.push([left().id, right().id])
      onCleanup(() => {
        cleanups.push([left().id, right().id])
      })
    })
    try {
      left({ id: 2 })
      right({ id: 3 })
      await Promise.resolve()
      expect(pairs).toEqual([
        [1, 2],
        [2, 3],
      ])
      expect(cleanups).toEqual([[1, 2]])
    } finally {
      stop()
    }
  })

  it.skipIf(!collect).each([
    { kind: 'signal', observed: false },
    { kind: 'signal', observed: true },
    { kind: 'memo', observed: false },
    { kind: 'memo', observed: true },
  ])(
    'releases a replaced $kind object after commit (observed: $observed)',
    async ({ kind, observed }) => {
      const source = createSignal<object | null>(null)
      const read = kind === 'memo' ? createMemo(() => source()) : source
      const owner = observed
        ? createRoot(() => {
            createEffect(() => {
              read()
            })
          })
        : undefined
      const replace = () => {
        const value = { bytes: new Uint8Array(1024 * 1024) }
        batch(() => {
          source(value)
        })
        read()
        const reference = new WeakRef(value)
        batch(() => {
          source(null)
        })
        read()
        return reference
      }
      const reference = replace()
      try {
        for (let i = 0; i < 4; i++) {
          await new Promise(resolve => setTimeout(resolve, 0))
          collect!()
        }
        expect(reference.deref() === undefined).toBe(true)
      } finally {
        owner?.dispose()
      }
    },
  )
})
