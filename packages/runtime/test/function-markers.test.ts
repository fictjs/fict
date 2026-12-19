import { describe, expect, it } from 'vitest'

import {
  isExplicitReactiveFn,
  isNonReactiveFn,
  isPropGetter,
  nonReactive,
  reactive,
} from '../src/function-markers'
import { __fictProp } from '../src/props'

describe('realm-wide function markers', () => {
  it.each([
    ['prop-getter', isPropGetter, __fictProp],
    ['reactive-fn', isExplicitReactiveFn, reactive],
    ['non-reactive-fn', isNonReactiveFn, nonReactive],
  ] as const)(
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
        const registry = new WeakSet([earlier])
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
})
