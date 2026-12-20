import { describe, expect, it, vi } from 'vitest'

import {
  createEffect,
  createMemo,
  createRoot,
  onCleanup,
  onDestroy,
  onMount,
  batch,
} from '../src/index'
import { createSignal, effectScope } from '../src/advanced'
import { createStore } from '../src/store'
import { cleanupGaps, type CleanupList } from '../src/cleanup-list'
import { clearRoot, getCurrentRoot, registerErrorHandler } from '../src/lifecycle'
import { isComponentRenderActive, runComponentRender } from '../src/render-phase'

describe('cleanup dependency isolation', () => {
  it('keeps relocated stops usable as a large sparse owner shrinks from the tail', () => {
    const closed: number[] = []
    const owner = createRoot(() => {
      const stops = Array.from({ length: 1024 }, (_, i) =>
        createEffect(() => () => {
          closed.push(i)
        }),
      )
      // Move all survivors, then retire most of them without making new holes.
      for (let i = 0; i < 512; i++) stops[i]!()
      const survivors: CleanupList = getCurrentRoot()!.cleanups
      expect(survivors).toHaveLength(512)
      expect(survivors[cleanupGaps]).toBeUndefined()
      for (let i = 1023; i >= 520; i--) stops[i]!()
      expect(getCurrentRoot()!.cleanups).toHaveLength(8)
      const extra = createEffect(() => () => {
        closed.push(1024)
      })
      stops[515]!()
      stops[515]!()
      extra()
      expect(closed.slice(-2)).toEqual([515, 1024])
    })
    owner.dispose()
    expect(closed.slice(-7)).toEqual([519, 518, 517, 516, 514, 513, 512])
    expect(closed).toHaveLength(1025)
    expect(new Set(closed).size).toBe(1025)
  })

  it('reuses moved effect positions without reading properties on user callbacks', () => {
    const closed: number[] = []
    const owner = createRoot(() => {
      const stops = Array.from({ length: 10 }, (_, i) =>
        createEffect(() => () => {
          closed.push(i)
        }),
      )
      const cleanup = new Proxy(
        () => {
          closed.push(10)
        },
        {
          get() {
            throw new Error('unexpected callback inspection')
          },
        },
      )
      onCleanup(cleanup)
      // Compaction moves 6 through 9 and a plain cleanup into positions 0 through 4.
      for (let i = 0; i < 6; i++) stops[i]!()
      const survivors: CleanupList = getCurrentRoot()!.cleanups
      expect(survivors).toHaveLength(5)
      expect(survivors[cleanupGaps]).toBeUndefined()
      for (let i = 11; i < 16; i++) {
        stops[i] = createEffect(() => () => {
          closed.push(i)
        })
      }
      // Each reused index must still address the correct owner slot.
      for (const i of [7, 13, 8, 6, 12, 14, 7, 14]) stops[i]!()
      expect(getCurrentRoot()!.cleanups.length).toBeLessThanOrEqual(5)
    })
    owner.dispose()
    expect(closed).toEqual([0, 1, 2, 3, 4, 5, 7, 13, 8, 6, 12, 14, 15, 11, 10, 9])
  })

  it('keeps new work registered during and after draining a sparse root', () => {
    const calls: string[] = []
    const failure = new Error('during cleanup')
    const parent = createRoot(() => {
      registerErrorHandler(error => {
        calls.push(error === failure ? 'handled' : 'unexpected')
        onCleanup(() => {
          calls.push('retry')
        })
        return true
      })
      onCleanup(() => {
        calls.push('last')
        onCleanup(() => {
          calls.push('nested')
        })
        throw failure
      })
      const stops = Array.from({ length: 512 }, () => createEffect(() => {}))
      for (let i = 0; i < 300; i++) stops[i]!()
      onCleanup(() => {
        calls.push('first')
      })
      return getCurrentRoot()!
    })
    try {
      clearRoot(parent.value)
      expect(calls).toEqual(['first', 'last', 'nested', 'handled'])
      expect(parent.value.cleanups).toHaveLength(1)
      clearRoot(parent.value)
      expect(calls).toEqual(['first', 'last', 'nested', 'handled', 'retry'])
      expect(parent.value.cleanups).toHaveLength(0)
    } finally {
      parent.dispose()
    }
  })

  it('restores the render phase before reporting the first of several teardown errors', () => {
    const calls: unknown[] = []
    runComponentRender(() => {
      const owner = createRoot(() => {
        registerErrorHandler((error, info) => {
          calls.push(['handled', error, info?.source, isComponentRenderActive()])
        })
        onCleanup(() => {
          calls.push(['cleanup', isComponentRenderActive()])
          throw new Error('later failure')
        })
        onMount(function () {
          calls.push(['mount', arguments.length, isComponentRenderActive()])
          return function () {
            calls.push(['unmount', arguments.length, isComponentRenderActive()])
            throw undefined
          }
        })
      })
      owner.dispose()
    })
    expect(calls).toEqual([
      ['mount', 0, false],
      ['unmount', 0, false],
      ['cleanup', false],
      ['handled', undefined, 'cleanup', true],
    ])
  })

  it.each(['effect', 'root', 'destroy'] as const)(
    'does not subscribe the disposing effect to %s cleanup reads',
    kind => {
      const cleanupValue = createSignal(0)
      const update = createSignal(0)
      const cleanupReads: number[] = []
      const cleanup = () => {
        cleanupReads.push(cleanupValue())
      }
      const dispose =
        kind === 'effect'
          ? createEffect(() => cleanup)
          : createRoot(() => {
              if (kind === 'root') onCleanup(cleanup)
              else onDestroy(cleanup)
            }).dispose
      const seen: number[] = []
      const stop = createEffect(() => {
        dispose()
        seen.push(update())
      })

      try {
        expect(cleanupReads).toEqual([0])
        batch(() => cleanupValue(1))
        expect(seen).toEqual([0])
        batch(() => update(1))
        expect(seen).toEqual([0, 1])
      } finally {
        stop()
        dispose()
      }
    },
  )

  it.each(['effect', 'nested effect', 'effect scope'])(
    'preserves the %s startup failure while releasing all subscriptions',
    kind => {
      const value = createSignal(0)
      const primary = new Error('startup')
      const secondary = new Error('cleanup')
      const cleanup = vi.fn(() => {
        throw secondary
      })
      const logger = vi.spyOn(console, 'error').mockImplementation(() => {
        throw new Error('logger')
      })
      let runs = 0
      const read = () => {
        value()
        runs++
        return cleanup
      }
      const setup = () => {
        if (kind === 'effect') onCleanup(read())
        else createEffect(read)
        throw primary
      }
      try {
        const start = kind === 'effect scope' ? effectScope : createEffect
        expect(() => start(setup)).toThrow(primary)
        expect(cleanup).toHaveBeenCalledOnce()
        expect(logger).toHaveBeenCalledWith(expect.any(String), secondary)
        batch(() => value(1))
        expect(runs).toBe(1)
      } finally {
        logger.mockRestore()
      }
    },
  )

  it('continues to report cleanup errors when stopping an active effect scope', () => {
    const failure = new Error('cleanup')
    const stop = effectScope(() => {
      createEffect(() => () => {
        throw failure
      })
    })
    expect(stop).toThrow(failure)
    expect(stop).not.toThrow()
  })

  it('keeps effects created by cleanup independently reactive', () => {
    const source = createSignal(0)
    const seen: number[] = []
    let stop = () => {}
    const dispose = createEffect(() => () => {
      stop = createEffect(() => {
        seen.push(source())
      })
    })

    dispose()
    batch(() => source(1))
    expect(seen).toEqual([0, 1])
    stop()
  })

  it('starts live effects inside rerun cleanup and restores the outer snapshot on every exit', () => {
    const source = createSignal(0)
    const doubled = createMemo(() => source() * 2)
    const [state] = createStore({ count: 0 })
    const outer: number[][] = []
    const inner: number[][] = []
    let stop = () => {}
    const dispose = createEffect(() => {
      const initial = source() === 0
      doubled()
      if (!initial) return
      return () => {
        outer.push([source(), doubled()])
        expect(() =>
          createEffect(() => {
            source()
            throw new Error('startup')
          }),
        ).toThrow('startup')
        outer.push([source(), doubled()])
        stop = createEffect(() => {
          inner.push([source(), doubled(), state.count])
        })
        outer.push([source(), doubled()])
      }
    })

    try {
      batch(() => {
        source(1)
        state.count = 1
      })
      batch(() => {
        state.count = 2
      })
      batch(() => source(2))
      expect(inner).toEqual([
        [1, 2, 1],
        [1, 2, 2],
        [2, 4, 2],
      ])
      expect(outer).toEqual([
        [0, 0],
        [0, 0],
        [0, 0],
      ])
    } finally {
      stop()
      dispose()
    }
  })

  it('drains reentrant root cleanup without transferring it to the disposing effect', () => {
    const calls: string[] = []
    const owner = createRoot(() => {
      onCleanup(() => {
        calls.push('cleanup')
        onCleanup(() => {
          calls.push('nested cleanup')
        })
      })
      onDestroy(() => {
        calls.push('destroy')
        onCleanup(() => {
          calls.push('destroy cleanup')
        })
      })
    })
    const stop = createEffect(() => {
      owner.dispose()
      onCleanup(() => {
        calls.push('effect cleanup')
      })
    })

    try {
      expect(calls).toEqual(['cleanup', 'nested cleanup', 'destroy', 'destroy cleanup'])
    } finally {
      stop()
    }
    expect(calls).toEqual([
      'cleanup',
      'nested cleanup',
      'destroy',
      'destroy cleanup',
      'effect cleanup',
    ])
  })
})
