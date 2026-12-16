import { describe, expect, it } from 'vitest'

import {
  createEffect,
  createMemo,
  createRoot,
  onCleanup,
  onDestroy,
  onMount,
  batch,
} from '../src/index'
import { createSignal } from '../src/advanced'
import { createStore } from '../src/store'
import { registerErrorHandler } from '../src/lifecycle'
import { isComponentRenderActive, runComponentRender } from '../src/render-phase'

describe('cleanup dependency isolation', () => {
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
