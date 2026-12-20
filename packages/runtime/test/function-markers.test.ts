import { describe, expect, it } from 'vitest'

import { isReactive } from '../src/binding'
import {
  isExplicitReactiveFn,
  isNonReactiveFn,
  isPropGetter,
  nonReactive,
  reactive,
} from '../src/function-markers'
import { __fictProp, createPropsProxy } from '../src/props'

describe('realm-wide function markers', () => {
  type Reader = () => number
  const markers: [string, (fn: Reader) => boolean, (fn: Reader) => Reader][] = [
    ['prop-getter', isPropGetter, __fictProp],
    ['reactive-fn', isExplicitReactiveFn, reactive],
    ['non-reactive-fn', isNonReactiveFn, nonReactive],
  ]

  it.each(markers)(
    'keeps %s lookups read-only and observes later registrations',
    (name, check, mark) => {
      const key = Symbol.for('fict:' + name + '-registry')
      const original = Object.getOwnPropertyDescriptor(globalThis, key)
      const earlier = Object.freeze(() => 1)
      const later = Object.freeze(() => 2)
      try {
        Reflect.deleteProperty(globalThis, key)
        const absent = check(earlier)
        const created = Object.prototype.hasOwnProperty.call(globalThis, key)
        // A different copy of the runtime can write first in this realm.
        const registry = new WeakSet<Reader>([earlier])
        Reflect.set(globalThis, key, registry)
        mark(later)
        expect(absent).toBe(false)
        expect(created).toBe(false)
        expect(check(earlier)).toBe(true)
        expect(check(later)).toBe(true)
        expect(registry.has(later)).toBe(true)
      } finally {
        if (original) Object.defineProperty(globalThis, key, original)
        else Reflect.deleteProperty(globalThis, key)
      }
    },
  )

  it.each([
    ['signal', true],
    ['computed', true],
    ['effect', false],
    ['effectScope', false],
  ] as const)(
    'preserves functions carrying the %s marker across runtime copies',
    (name, tracked) => {
      const fn = Object.freeze(
        Object.assign(
          () => {
            throw new Error('must not be invoked')
          },
          {
            [Symbol.for('fict:' + name)]: true,
          },
        ),
      )
      expect(createPropsProxy({ fn }).fn).toBe(fn)
      expect(isNonReactiveFn(fn)).toBe(false)
      expect(isReactive(fn)).toBe(tracked)
      expect(isReactive(nonReactive(fn))).toBe(false)
    },
  )

  it('checks marker values strictly and short circuits later accessors', () => {
    const first = Symbol.for('fict:signal')
    const next = Symbol.for('fict:computed')
    const fn = Object.defineProperties(() => 1, {
      [first]: { value: true },
      [next]: {
        get() {
          throw new Error('unexpected getter')
        },
      },
    })
    expect(isReactive(fn)).toBe(true)
    expect(createPropsProxy({ fn }).fn).toBe(fn)
    const unmarked = Object.assign(() => 1, { [first]: 1, [next]: 'true' })
    expect(isReactive(unmarked)).toBe(false)
    expect(createPropsProxy({ fn: unmarked }).fn).toBe(unmarked)
    expect(isNonReactiveFn(unmarked)).toBe(true)
    expect(isReactive({ [first]: true })).toBe(false)
  })
})
