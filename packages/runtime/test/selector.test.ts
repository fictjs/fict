import { describe, expect, it } from 'vitest'

import { createSelector, createSignal } from '../src/advanced'
import { batch, createEffect, createMemo, createRoot } from '../src/index'
import { getCurrentRoot } from '../src/lifecycle'
import { startTransition } from '../src/scheduler'
import { effect as rawEffect, effectScope } from '../src/signal'

describe('selector predicates', () => {
  it('keeps unselected keys independent across writes, owners and re-subscriptions', () => {
    const left = createSignal(0)
    const right = createSignal(2)
    const a = createRoot(() => createSelector(() => left()))
    const b = createRoot(() => createSelector(() => right()))
    const results: boolean[][] = []
    const watch = () =>
      createEffect(() => {
        results.push([a.value(1), a.value(2), b.value(1), b.value(2)])
      })
    let stop = watch()
    try {
      batch(() => {
        left(1)
        right(1)
      })
      batch(() => {
        left(0)
        right(2)
      })
      stop()
      batch(() => left(2))
      stop = watch()
      batch(() => right(0))
      expect(results).toEqual([
        [false, false, false, true],
        [true, false, true, false],
        [false, false, false, true],
        [false, true, false, true],
        [false, true, false, false],
      ])
    } finally {
      stop()
      a.dispose()
      b.dispose()
    }
  })

  it('allows several initially selected keys to change and return to their defaults', () => {
    const source = createSignal(3)
    const owner = createRoot(() =>
      createSelector<number>(
        () => source(),
        (key, mask) => !!(key & mask),
      ),
    )
    const results: boolean[][] = []
    const stop = createEffect(() => {
      results.push([owner.value(1), owner.value(2), owner.value(4)])
    })
    try {
      for (const mask of [0, 6, 0, 3]) batch(() => source(mask))
      expect(results).toEqual([
        [true, true, false],
        [false, false, false],
        [false, true, true],
        [false, false, false],
        [true, true, false],
      ])
    } finally {
      stop()
      owner.dispose()
    }
  })

  it('does not retain a key if its first comparison stops the reader', () => {
    const source = createSignal(0)
    const enabled = createSignal(false)
    const comparisons: number[] = []
    let stop: () => void
    const owner = createRoot(() =>
      createSelector<number>(
        () => source(),
        (key, value) => {
          comparisons.push(value)
          stop()
          return key === value
        },
      ),
    )
    const seen: boolean[] = []
    stop = createEffect(() => {
      if (enabled()) seen.push(owner.value(1))
    })
    try {
      batch(() => enabled(true))
      batch(() => source(1))
      expect(seen).toEqual([false])
      expect(comparisons).toEqual([0])
      const fresh = createEffect(() => {
        seen.push(owner.value(1))
      })
      try {
        batch(() => source(2))
        expect(seen).toEqual([false, true, false])
      } finally {
        fresh()
      }
    } finally {
      stop()
      owner.dispose()
    }
  })

  it('shares a subscription created while the first predicate is running', () => {
    const source = createSignal(1)
    let pending = true
    let disposeInner = () => {}
    const outer: boolean[] = []
    const inner: boolean[] = []
    const root = createRoot(() =>
      createSelector<number>(
        () => source(),
        (key, value) => {
          if (pending) {
            pending = false
            disposeInner = createRoot(() =>
              createEffect(() => {
                inner.push(root.value(1))
              }),
            ).dispose
          }
          return key === value
        },
      ),
    )
    const stop = createEffect(() => {
      outer.push(root.value(1))
    })
    try {
      batch(() => source(2))
      stop()
      batch(() => source(1))
      expect(outer).toEqual([true, false])
      expect(inner).toEqual([true, false, true])
    } finally {
      stop()
      disposeInner()
      root.dispose()
    }
  })

  it.each([false, true])(
    'refreshes cached selection chains inside a batch (custom: %s)',
    custom => {
      const source = createSignal(0)
      let missed = 0
      const owner = createRoot(() => {
        const matches = createSelector<number>(
          () => source(),
          custom ? (key, x) => key === x : undefined,
        )
        const first = createMemo(() => matches(1))
        const selected = createMemo(() => first())
        const unrelated = createMemo(() => {
          missed++
          return matches(9)
        })
        return { fresh: createMemo(() => matches(1)), selected, unrelated }
      })
      const { fresh, selected, unrelated } = owner.value
      try {
        expect(selected()).toBe(false)
        expect(unrelated()).toBe(false)
        batch(() => {
          for (const key of [1, 2, 1]) {
            source(key)
            expect(selected()).toBe(key === 1)
            expect(unrelated()).toBe(false)
          }
          expect(fresh()).toBe(true)
        })
        expect(missed).toBe(1)
      } finally {
        owner.dispose()
      }
    },
  )

  it('avoids a stale first render when a consumer was scheduled before the source', () => {
    const source = createSignal(0)
    const visible = createSignal(false)
    const seen: boolean[][] = []
    const owner = createRoot(() => {
      const first = createSelector(() => source())
      const second = createSelector(() => first(1))
      const third = createSelector(() => second(true))
      const selected = createMemo(() => third(true))
      selected()
      createEffect(() => {
        if (visible()) seen.push([selected(), first(1), second(true), third(true)])
      })
    })
    try {
      batch(() => {
        visible(true)
        source(1)
      })
      batch(() => source(2))
      expect(seen).toEqual([
        [true, true, true, true],
        [false, false, false, false],
      ])
    } finally {
      owner.dispose()
    }
  })

  it('settles selector dependencies before checking a sibling that can pull the same source', () => {
    const selected = createSignal(0)
    const trigger = createSignal(0)
    const seen: number[] = []
    const owner = createRoot(() => {
      const matches = createSelector<number>(selected)
      const first = createMemo(() => matches(1))
      const second = createMemo(() => {
        trigger()
        return Number(matches(2))
      })
      const joined = createMemo(() => (first() ? 1 : second()))
      createEffect(() => {
        seen.push(joined())
      })
    })
    try {
      batch(() => {
        trigger(1)
        selected(1)
      })
      expect(seen).toEqual([0, 1])
    } finally {
      owner.dispose()
    }
  })

  it.each(['effect', 'memo'])('allows a pending %s to replace a child before reading it', kind => {
    const visible = createSignal(true)
    const source = createSignal(1)
    const seen: boolean[] = []
    const root = createRoot(() => {
      const branch = () => {
        if (!visible()) return false
        const matches = createSelector(() => {
          const value = source()
          if (!value) throw new Error('stale child')
          return value
        })
        return matches(1)
      }
      const read = kind === 'memo' ? createMemo(branch) : branch
      createEffect(() => {
        seen.push(read())
      })
    })
    try {
      batch(() => {
        visible(false)
        source(0)
      })
      expect(seen).toEqual([true, false])
    } finally {
      root.dispose()
    }
  })

  it('leaves a queued consumer able to retry after a source fails during validation', () => {
    const source = createSignal(0)
    const trigger = createSignal(0)
    const seen: boolean[] = []
    const root = createRoot(() => {
      const matches = createSelector(() => {
        const value = source()
        if (value === 1) throw new Error('unavailable')
        return value
      })
      const read = createMemo(() => matches(2))
      createEffect(() => {
        trigger()
        seen.push(read())
      })
    })
    try {
      expect(() =>
        batch(() => {
          trigger(1)
          source(1)
        }),
      ).toThrow('unavailable')
      batch(() => source(2))
      expect(seen).toEqual([false, true])
    } finally {
      root.dispose()
    }
  })

  it('does not eagerly run unrelated selectors and keeps the priority of a pulled selector', () => {
    const selected = createSignal(0)
    const other = createSignal(0)
    const urgent = createSignal(0)
    const order: string[] = []
    let samples = 0
    const owner = createRoot(() => {
      const first = createSelector<number>(selected)
      createSelector(() => {
        samples++
        return other()
      })
      const read = createMemo(() => first(1))
      read()
      createEffect(() => {
        if (first(1)) order.push('selection')
      })
      createEffect(() => {
        if (urgent()) order.push('urgent')
      })
      return read
    })
    try {
      batch(() => {
        startTransition(() => {
          selected(1)
          other(1)
        })
        expect(owner.value()).toBe(true)
        expect(samples).toBe(1)
        urgent(1)
      })
      expect(samples).toBe(2)
      expect(order).toEqual(['urgent', 'selection'])
    } finally {
      owner.dispose()
    }
  })

  it.each(['source', 'predicate'])(
    'keeps the last result when the %s disposes its owner',
    stage => {
      const selected = createSignal(1)
      let dispose = () => {}
      const owner = createRoot(() =>
        createSelector<number>(
          () => {
            const next = selected()
            if (next === 2 && stage === 'source') dispose()
            return next
          },
          (key, value) => {
            if (value === 2 && stage === 'predicate') dispose()
            return key === value
          },
        ),
      )
      dispose = owner.dispose
      const seen: boolean[] = []
      const stop = createEffect(() => {
        seen.push(owner.value(1))
      })
      try {
        batch(() => selected(2))
        expect(seen).toEqual([true])
        expect(owner.value(1)).toBe(true)
        expect(owner.value(2)).toBe(false)
      } finally {
        stop()
        owner.dispose()
      }
    },
  )

  it('freezes both tracked and imperative reads when a detached scope stops', () => {
    const selected = createSignal(1)
    let matches!: (key: number) => boolean
    const stop = effectScope(() => {
      matches = createSelector(() => selected())
    })
    batch(() => selected(2))
    stop()
    batch(() => selected(3))
    const seen: boolean[] = []
    const stopObserver = createEffect(() => {
      seen.push(matches(2), matches(3))
    })
    try {
      expect([matches(2), matches(3)]).toEqual([true, false])
      batch(() => selected(4))
      expect(seen).toEqual([true, false])
    } finally {
      stopObserver()
    }
  })

  it('reads the latest source imperatively before flush and inside a batch', () => {
    const selected = createSignal(1)
    const root = createRoot(() => ({
      matches: createSelector(() => selected()),
      custom: createSelector<number, string>(
        () => selected(),
        (key, value) => key === `row-${value}`,
      ),
    }))
    try {
      const { matches, custom } = root.value
      selected(2)
      expect([matches(2), matches(1), custom('row-2')]).toEqual([true, false, true])
      batch(() => {
        selected(3)
        expect([matches(3), matches(2), custom('row-3')]).toEqual([true, false, true])
      })
      expect(matches(3)).toBe(true)
    } finally {
      root.dispose()
    }
  })

  it('compares against the published result when an object is invalidated in place', () => {
    const item = { id: 1 }
    const source = createSignal(item, { equals: false })
    const seen: boolean[][] = []
    const owner = createRoot(() => {
      const matches = createSelector<typeof item, number>(
        () => source(),
        (key, value) => key === value.id,
      )
      createEffect(() => {
        seen.push([matches(1), matches(2)])
      })
    })
    try {
      item.id = 2
      batch(() => source(item))
      batch(() => source({ id: 3 }))
      expect(seen).toEqual([
        [true, false],
        [false, true],
        [false, false],
      ])
    } finally {
      owner.dispose()
    }
  })

  it('publishes custom predicate changes only after all keys compare successfully', () => {
    const source = createSignal(1)
    const seen: boolean[][] = []
    const owner = createRoot(() => {
      const matches = createSelector<number>(
        () => source(),
        (key, value) => {
          if (key === 2 && value === 2) throw new Error('comparison failed')
          return key === value
        },
      )
      const first = createMemo(() => matches(1))
      createEffect(() => {
        seen.push([first(), matches(2)])
      })
      return first
    })
    try {
      expect(() => batch(() => source(2))).toThrow('comparison failed')
      expect(owner.value()).toBe(true)
      batch(() => source(3))
      expect(seen).toEqual([
        [true, false],
        [false, false],
      ])
    } finally {
      owner.dispose()
    }
  })

  it('compares keys with the source instead of comparing successive sources', () => {
    const selected = createSignal(1)
    const values: boolean[] = []
    const owner = createRoot(() => {
      const matches = createSelector(
        () => selected(),
        (key, value) => key <= value,
      )
      createEffect(() => {
        values.push(matches(2))
      })
    })

    try {
      batch(() => selected(2))
      batch(() => selected(3))
      batch(() => selected(1))
      expect(values).toEqual([false, true, false])
    } finally {
      owner.dispose()
    }
  })

  it('accepts different key and source types without passing a source as a key', () => {
    const selected = createSignal(1)
    const values: boolean[] = []
    const owner = createRoot(() => {
      const matches = createSelector<number, string>(
        () => selected(),
        (key, value) => key.toLowerCase() === `row-${value}`,
      )
      createEffect(() => {
        values.push(matches('ROW-2'))
      })
    })

    try {
      batch(() => selected(2))
      batch(() => selected(3))
      expect(values).toEqual([false, true, false])
    } finally {
      owner.dispose()
    }
  })

  it('lets custom predicates distinguish signed zero keys across source changes', () => {
    const selected = createSignal<number>(0, { equals: Object.is })
    const seen: boolean[][] = []
    const owner = createRoot(() => {
      const matches = createSelector<number>(() => selected(), Object.is)
      createEffect(() => {
        seen.push([matches(+0), matches(-0), matches(NaN)])
      })
      return matches
    })
    try {
      for (const value of [-0, NaN, -0, +0]) {
        batch(() => selected(value))
        expect(seen[seen.length - 1]).toEqual([+0, -0, NaN].map(owner.value))
      }
      expect(seen).toEqual([
        [true, false, false],
        [false, true, false],
        [false, false, true],
        [false, true, false],
        [true, false, false],
      ])
    } finally {
      owner.dispose()
    }
  })

  it('retains the positive zero subscription when the negative zero consumer stops', () => {
    const selected = createSignal<number>(-0, { equals: Object.is })
    const positive: boolean[] = []
    const owner = createRoot(() => {
      const matches = createSelector<number>(() => selected(), Object.is)
      const stop = createEffect(() => {
        matches(-0)
      })
      createEffect(() => {
        positive.push(matches(+0))
      })
      return stop
    })
    try {
      owner.value()
      batch(() => selected(+0))
      expect(positive).toEqual([false, true])
    } finally {
      owner.dispose()
    }
  })

  it('keeps NaN keys unselected under strict equality', () => {
    const selected = createSignal(NaN)
    const nanValues: boolean[] = []
    const oneValues: boolean[] = []
    const owner = createRoot(() => {
      const matches = createSelector(() => selected())
      createEffect(() => {
        nanValues.push(matches(NaN))
      })
      createEffect(() => {
        oneValues.push(matches(1))
      })
    })

    try {
      batch(() => selected(NaN))
      batch(() => selected(1))
      batch(() => selected(NaN))
      expect(nanValues).toEqual([false])
      expect(oneValues).toEqual([false, true, false])
    } finally {
      owner.dispose()
    }
  })
})

describe('selector subscriptions', () => {
  it.each(['effect', 'raw effect', 'memo'])('releases keys after the last %s stops', mode => {
    const selected = createSignal(0)
    let comparisons = 0
    const owner = createRoot(() =>
      createSelector(
        () => selected(),
        (key, value) => {
          comparisons++
          return key === value
        },
      ),
    )
    const read = mode === 'memo' ? createMemo(() => owner.value(1)) : () => owner.value(1)
    const stop = (mode === 'raw effect' ? rawEffect : createEffect)(() => {
      read()
    })
    try {
      stop()
      comparisons = 0
      batch(() => selected(1))
      expect(comparisons).toBe(0)
    } finally {
      stop()
      owner.dispose()
    }
  })

  it('shares a key until its last consumer detaches and reinitializes it on demand', () => {
    const selected = createSignal(1)
    const owner = createRoot(() => createSelector(() => selected()))
    const first: boolean[] = []
    const second: boolean[] = []
    const watch = (values: boolean[]) =>
      createEffect(() => {
        values.push(owner.value(1))
      })
    const stopFirst = watch(first)
    const stopSecond = watch(second)
    try {
      batch(() => selected(2))
      stopFirst()
      batch(() => selected(1))
      expect(first).toEqual([true, false])
      expect(second).toEqual([true, false, true])
      stopSecond()
      batch(() => selected(3))
      const stopAgain = watch(first)
      try {
        batch(() => selected(1))
        expect(first).toEqual([true, false, false, true])
      } finally {
        stopAgain()
      }
    } finally {
      stopFirst()
      stopSecond()
      owner.dispose()
    }
  })

  it('retains only the live keys of a consumer that changes its selection key', () => {
    const selected = createSignal(-1)
    const key = createSignal(0)
    let comparisons = 0
    const owner = createRoot(() => {
      const matches = createSelector(
        () => selected(),
        (candidate, value) => {
          comparisons++
          return candidate === value
        },
      )
      createEffect(() => {
        matches(key())
      })
      return getCurrentRoot()!
    })
    try {
      for (let i = 1; i <= 1000; i++) batch(() => key(i))
      comparisons = 0
      batch(() => selected(1000))
      expect(comparisons).toBe(1)
      expect(owner.value.cleanups).toHaveLength(2)
    } finally {
      owner.dispose()
    }
  })

  it('samples even an undefined initial selector value exactly once', () => {
    const selected = createSignal<number | undefined>(undefined)
    let reads = 0
    const seen: boolean[] = []
    const owner = createRoot(() => {
      const matches = createSelector(() => {
        reads++
        return selected()
      })
      createEffect(() => {
        seen.push(matches(undefined))
      })
    })
    try {
      expect(reads).toBe(1)
      batch(() => selected(1))
      batch(() => selected(undefined))
      expect(reads).toBe(3)
      expect(seen).toEqual([true, false, true])
    } finally {
      owner.dispose()
    }
  })

  it('keeps source initialization private to the selector effect', () => {
    const selected = createSignal(0)
    let creations = 0
    const owner = createRoot(() => {
      createEffect(() => {
        creations++
        createSelector(() => selected())
      })
    })
    try {
      batch(() => selected(1))
      expect(creations).toBe(1)
    } finally {
      owner.dispose()
    }
  })

  it('releases selectors with a rerunning reactive owner', () => {
    const generation = createSignal(0)
    const selected = createSignal(0)
    const owner = createRoot(() => {
      createEffect(() => {
        generation()
        createSelector(() => selected())
      })
      return getCurrentRoot()!
    })
    try {
      for (let i = 1; i <= 100; i++) batch(() => generation(i))
      expect(owner.value.cleanups).toHaveLength(1)
    } finally {
      owner.dispose()
    }
  })

  it('treats detached scopes as imperative reads but tracks through nested scopes', () => {
    const selected = createSignal(0)
    let comparisons = 0
    const owner = createRoot(() =>
      createSelector(
        () => selected(),
        (key, value) => {
          comparisons++
          return key === value
        },
      ),
    )
    try {
      selected(1)
      const detached = effectScope(() => {
        for (let key = 0; key < 100; key++) expect(owner.value(key)).toBe(key === 1)
      })
      detached()
      comparisons = 0
      batch(() => selected(2))
      expect(comparisons).toBe(0)
      const seen: boolean[] = []
      const stop = createEffect(() => {
        effectScope(() => {
          effectScope(() => {
            seen.push(owner.value(2))
          })
        })
      })
      try {
        batch(() => selected(3))
        expect(seen).toEqual([true, false])
      } finally {
        stop()
      }
    } finally {
      owner.dispose()
    }
  })

  it('does not retain keys read without a reactive subscriber', () => {
    const selected = createSignal(0)
    let comparisons = 0
    const owner = createRoot(() => {
      const matches = createSelector(
        () => selected(),
        (key, value) => {
          comparisons++
          return key === value
        },
      )
      for (let key = 0; key < 1000; key++) expect(matches(key)).toBe(key === 0)
      return matches
    })

    try {
      comparisons = 0
      batch(() => selected(1))
      expect(comparisons).toBe(0)
      expect(owner.value(1)).toBe(true)
      expect(owner.value(0)).toBe(false)
    } finally {
      owner.dispose()
    }
  })
})
