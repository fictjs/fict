import { describe, expect, it } from 'vitest'

import { batch, createEffect, createMemo, createRoot, onCleanup } from '../src/index'
import { createSignal } from '../src/advanced'
import { effectScope, trigger } from '../src/signal'
import { getCurrentRoot, registerErrorHandler } from '../src/lifecycle'
import { createRenderBinding } from '../src/effect'

describe('nested effect cleanup', () => {
  it('keeps the running owner for late cleanups after a self-stop', () => {
    const tick = createSignal(false)
    const seen: unknown[] = []
    let stop!: () => void
    const owner = createRoot(() => {
      stop = createEffect(() => {
        if (!tick()) return
        stop()
        onCleanup(() => {
          seen.push(getCurrentRoot())
        })
        return () => {
          seen.push(getCurrentRoot())
        }
      })
      return getCurrentRoot()
    })
    const other = createRoot(() => batch(() => tick(true)))
    other.dispose()
    owner.dispose()
    expect(owner.value).toBeDefined()
    expect(seen).toEqual([owner.value, owner.value])
  })

  it.each(['prepare', 'commit'])('routes a %s error after a self-stop to its owner', phase => {
    const tick = createSignal(false)
    const seen: unknown[] = []
    const error = new Error(phase)
    let stop!: () => void
    function fail(): never {
      stop()
      throw error
    }
    const owner = createRoot(() => {
      registerErrorHandler(err => {
        seen.push(err)
      })
      stop = createRenderBinding(
        () => {
          const active = tick()
          if (active && phase === 'prepare') fail()
          return active
        },
        active => {
          if (active) fail()
        },
      )
    })
    batch(() => tick(true))
    batch(() => tick(false))
    owner.dispose()
    expect(seen).toEqual([error])
  })

  it.each([false, true])('cleans children when their parent re-runs (root: %s)', rooted => {
    const source = createSignal(0)
    const childSource = createSignal(0)
    const cleanups: number[] = []
    const seen: number[] = []
    const setup = () =>
      createEffect(() => {
        const generation = source()
        createEffect(() => {
          seen.push(childSource())
          onCleanup(() => {
            cleanups.push(generation)
          })
        })
      })
    const owner = rooted ? createRoot(setup) : undefined
    const stop = owner?.value ?? setup()

    try {
      batch(() => source(1))
      expect(cleanups).toEqual([0])
      batch(() => childSource(1))
      expect(seen).toEqual([0, 0, 1])
      expect(cleanups).toEqual([0, 1])
      stop()
      expect(cleanups).toEqual([0, 1, 1])
    } finally {
      stop()
      owner?.dispose()
    }
    expect(cleanups).toEqual([0, 1, 1])
  })

  it('queues watching ancestors first even when the deepest child was notified first', () => {
    const parent = createSignal(0)
    const child = createSignal(0)
    const calls: string[] = []
    const stop = createEffect(() => {
      const generation = parent()
      calls.push('parent ' + generation)
      createEffect(() => {
        createEffect(() => {
          calls.push('leaf ' + generation + '/' + child())
          onCleanup(() => calls.push('dispose ' + generation))
        })
      })
    })
    try {
      batch(() => {
        child(1)
        parent(1)
      })
      expect(calls).toEqual(['parent 0', 'leaf 0/0', 'dispose 0', 'parent 1', 'leaf 1/1'])
      calls.length = 0
      batch(() => child(2))
      expect(calls).toEqual(['dispose 1', 'leaf 1/2'])
    } finally {
      stop()
    }
  })

  it('runs managed cleanups when a raw effect scope is disposed', () => {
    const calls: string[] = []
    const stop = effectScope(() => {
      createEffect(() => () => {
        calls.push('cleanup')
      })
    })

    stop()
    stop()
    expect(calls).toEqual(['cleanup'])
  })

  it('keeps fresh memo subscribers installed after a reentrant scope disposal', () => {
    const source = createSignal(0)
    const memo = createMemo(() => source())
    const seen: number[] = []
    let stopFresh: (() => void) | undefined
    const stop = effectScope(() => {
      createEffect(() => () => {
        stop()
        stopFresh = createEffect(() => {
          seen.push(memo())
        })
      })
      memo()
    })
    try {
      stop()
      batch(() => source(1))
      batch(() => source(2))
      expect(seen).toEqual([0, 1, 2])
    } finally {
      stopFresh?.()
    }
  })

  it.each(['scope', 'trigger'])('skips siblings stopped from a child cleanup in %s', mode => {
    const calls: string[] = []
    const setup = () => {
      createEffect(() => () => {
        calls.push('first')
        stopSibling()
      })
      const stopSibling = createEffect(() => () => {
        calls.push('second')
      })
      createEffect(() => () => {
        calls.push('last')
      })
    }
    if (mode === 'trigger') trigger(setup)
    else {
      const stop = effectScope(setup)
      stop()
      stop()
    }
    expect(calls).toEqual(['first', 'second', 'last'])
  })

  it('finishes disposing sibling effects when a child cleanup throws', () => {
    const source = createSignal(0)
    const calls: string[] = []
    const failure = new Error('child cleanup failed')
    let runs = 0
    const stop = effectScope(() => {
      for (const name of ['first', 'second']) {
        createEffect(() => {
          source()
          runs++
          return () => {
            calls.push(name)
            if (name === 'first') throw failure
          }
        })
      }
    })

    expect(stop).toThrow(failure)
    expect(calls).toEqual(['first', 'second'])
    batch(() => source(1))
    expect(runs).toBe(2)
    expect(stop).not.toThrow()
    expect(calls).toEqual(['first', 'second'])
  })

  it('reclaims manually stopped cleanup slots without reordering live callbacks', () => {
    const calls: string[] = []
    const owner = createRoot(() => {
      createEffect(() => () => {
        calls.push('first')
      })
      const root = getCurrentRoot()!
      const initial = root.cleanups.length
      for (let i = 0; i < 100; i++) {
        const a = createEffect(() => {})
        const b = createEffect(() => {})
        a()
        b()
        a()
      }
      expect(root.cleanups).toHaveLength(initial)
      createEffect(() => () => {
        calls.push('last')
      })
    })
    owner.dispose()
    expect(calls).toEqual(['last', 'first'])
  })

  it('bounds cleanup storage while swapping a live subscription before stopping its predecessor', () => {
    const calls: number[] = []
    const owner = createRoot(() => {
      const root = getCurrentRoot()!
      onCleanup(() => calls.push(-1))
      let stop = createEffect(() => {})
      for (let i = 0; i < 1000; i++) {
        const next = createEffect(() => () => {
          calls.push(i)
        })
        stop()
        stop = next
        if (i === 500) onCleanup(() => calls.push(-2))
      }
      expect(root.cleanups.length).toBeLessThan(16)
    })
    expect(calls).toEqual(Array.from({ length: 999 }, (_, index) => index))
    owner.dispose()
    expect(calls.slice(-3)).toEqual([999, -2, -1])
  })

  it('does not accumulate disposed child cleanups on a long-lived root', () => {
    const source = createSignal(0)
    let cleanups = 0
    const owner = createRoot(() => {
      createEffect(() => {
        source()
        createEffect(() => () => {
          cleanups++
        })
      })
      return getCurrentRoot()!
    })

    for (let i = 1; i <= 100; i++) batch(() => source(i))
    expect(cleanups).toBe(100)
    expect(owner.value.cleanups).toHaveLength(1)
    owner.dispose()
    expect(cleanups).toBe(101)
  })

  it('cleans managed children when scope construction throws', () => {
    let cleanups = 0
    const failure = new Error('scope initialization failed')
    expect(() =>
      effectScope(() => {
        createEffect(() => () => {
          cleanups++
        })
        throw failure
      }),
    ).toThrow(failure)
    expect(cleanups).toBe(1)
  })
})
