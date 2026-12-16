import { describe, expect, it } from 'vitest'

import { batch, createEffect, createRoot } from '../src/index'
import { createSignal } from '../src/advanced'
import { createStore } from '../src/store'
import { __fictCreateStoreTracker } from '../src/store-tracking'

describe('store property subscriptions', () => {
  it('drops the initial property sample if initialization stops its only reader', () => {
    const enabled = createSignal(false)
    const target = {}
    let stop: () => void
    const tracker = __fictCreateStoreTracker<number>((_object, _key, value) => {
      stop()
      return value
    })
    stop = createEffect(() => {
      if (enabled()) tracker.track(target, 'key', 1)
    })
    batch(() => enabled(true))
    expect(tracker.get(target, 'key')).toBeUndefined()
    const next = createEffect(() => tracker.track(target, 'key', 2))
    try {
      expect(tracker.get(target, 'key')?.pendingValue).toBe(2)
    } finally {
      next()
    }
    expect([...tracker.keys(target)]).toEqual([])
  })

  it.each(['list', 'promotion', 'map'])(
    'keeps the replacement when an old reader detaches (%s)',
    mode => {
      const tracker = __fictCreateStoreTracker<number>()
      const target = {}
      if (mode === 'map') {
        const stop = createEffect(() => tracker.track(target, 'initial', 0))
        expect([...tracker.keys(target)]).toEqual(['initial'])
        stop()
      }
      const first = createEffect(() => tracker.track(target, 'key', 1))
      // Retain the old observer across the switch to the native map as well.
      if (mode === 'promotion') expect([...tracker.keys(target)]).toEqual(['key'])
      const old = tracker.get(target, 'key')!
      first()
      const late = createEffect(() => {
        old.signal()
      })
      let reads = 0
      const current = createEffect(() => {
        tracker.track(target, 'key', 2)
        reads++
      })
      try {
        const replacement = tracker.get(target, 'key')!
        expect(replacement).not.toBe(old)
        late()
        expect(tracker.get(target, 'key')).toBe(replacement)
        batch(() => replacement.signal(3))
        expect(reads).toBe(2)
      } finally {
        late()
        current()
      }
      expect(tracker.get(target, 'key')).toBeUndefined()
    },
  )

  it('preserves a reader that promotes the index during initialization', () => {
    const target = {}
    let first = true
    let nestedReads = 0
    let outerReads = 0
    let dispose = () => {}
    const tracker = __fictCreateStoreTracker<number>((object, key, value) => {
      if (first) {
        first = false
        dispose = createRoot(() => {
          createEffect(() => {
            for (let i = 0; i < 13; i++) tracker.track(object, String(i), i)
            tracker.track(object, key, value)
            nestedReads++
          })
        }).dispose
      }
      return value
    })
    const stop = createEffect(() => {
      tracker.track(target, 'key', 0)
      outerReads++
    })
    try {
      batch(() => tracker.get(target, 'key')!.signal(1))
      expect([outerReads, nestedReads]).toEqual([2, 2])
      stop()
      batch(() => tracker.get(target, 'key')!.signal(2))
      expect([outerReads, nestedReads]).toEqual([2, 3])
    } finally {
      stop()
      dispose()
    }
    expect([...tracker.keys(target)]).toEqual([])
  })

  it.each([5, 12, 13, 50])('keeps live insertion order with %i observed keys', count => {
    const tracker = __fictCreateStoreTracker<number>()
    const target = {}
    const keys = [
      '__proto__',
      'constructor',
      Symbol('key'),
      Symbol('key'),
      ...Array.from({ length: count - 4 }, (_, i) => String(i)),
    ]
    const visits = new Map<string | symbol, number>()
    const subscribe = (key: string | symbol) =>
      createEffect(() => {
        tracker.track(target, key, 0)
        visits.set(key, (visits.get(key) ?? 0) + 1)
      })
    const stops = keys.map(subscribe)
    try {
      // Remove the head, one interior link and the tail. Reinsert the
      // interior key while its neighbours still have readers.
      stops[0]!()
      stops[2]!()
      stops[count - 1]!()
      expect(tracker.get(target, keys[2]!)).toBeUndefined()
      stops.push(subscribe(keys[2]!))
      const expected = [keys[1]!, ...keys.slice(3, -1), keys[2]!]
      expect([...tracker.keys(target)]).toEqual(expected)

      const live: (string | symbol)[] = []
      for (const key of tracker.keys(target)) {
        live.push(key)
        if (key === keys[1]) {
          stops[3]!()
          stops.push(subscribe(keys[0]!))
        }
      }
      expect(live).toEqual([keys[1], ...expected.slice(2), keys[0]])

      batch(() => {
        tracker.get(target, keys[2]!)!.signal(1)
      })
      expect(visits.get(keys[2]!)).toBe(3)
      expect(visits.get(keys[3]!)).toBe(1)
    } finally {
      for (const stop of stops) stop()
    }
    expect([...tracker.keys(target)]).toEqual([])
  })

  it.each([3, 20])('updates %i sparse indices across truncation and reinsertion', count => {
    const indices = Array.from({ length: count }, (_, i) => (i + 1) * 100_000)
    const raw: number[] = []
    for (const index of indices) raw[index] = index
    const [state] = createStore(raw)
    const seen: unknown[] = []
    const stop = createEffect(() => {
      seen.push(
        indices.map(i => [state[i], i in state, Object.getOwnPropertyDescriptor(state, i)?.value]),
      )
    })
    try {
      batch(() => {
        state.length = 0
      })
      batch(() => {
        for (const index of indices) state[index] = -index
      })
      expect(seen).toEqual([
        indices.map(i => [i, true, i]),
        indices.map(() => [undefined, false, undefined]),
        indices.map(i => [-i, true, -i]),
      ])
    } finally {
      stop()
    }
  })
})
