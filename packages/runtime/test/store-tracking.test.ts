import { describe, expect, it } from 'vitest'

import { batch, createEffect } from '../src/index'
import { createStore } from '../src/store'
import { __fictCreateStoreTracker } from '../src/store-tracking'

describe('store property subscriptions', () => {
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
