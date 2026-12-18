/// <reference lib="es2021.weakref" />
import { describe, expect, it } from 'vitest'

import { batch, createEffect, createRoot, onCleanup, onMount, untrack } from '../src/index'
import { createSignal, effectScope } from '../src/advanced'
import { addEventListener, bindClass, bindProperty, createKeyedList } from '../src/internal'
import { getCurrentRoot } from '../src/lifecycle'

const collect = (globalThis as typeof globalThis & { gc?: () => void }).gc
async function collectGarbage() {
  for (let i = 0; i < 6; i++) {
    await new Promise(resolve => setTimeout(resolve, 0))
    collect!()
  }
}

function mountRow(setup: (el: HTMLElement) => void) {
  const container = document.createElement('div')
  const list = createKeyedList(
    () => [1],
    id => id,
    () => {
      const span = document.createElement('span')
      setup(span)
      return [span]
    },
  )
  container.append(list.marker)
  list.flush?.()
  return list
}

describe('keyed row ownership', () => {
  it('does not reorder effects outside the render graph among other cleanups', () => {
    const calls: string[] = []
    const list = mountRow(() => {
      createEffect(() => () => {
        calls.push('first')
      })
      untrack(() => {
        createEffect(() => () => {
          calls.push('untracked')
        })
      })
      onCleanup(() => {
        calls.push('root')
      })
      createEffect(() => () => {
        calls.push('second')
      })
    })
    list.dispose()
    expect(calls).toEqual(['first', 'second', 'root', 'untracked'])
  })

  it('keeps the registration boundary stable as mounted work and new cleanup are added', () => {
    const calls: string[] = []
    let stop!: () => void
    const list = mountRow(() => {
      createEffect(() => () => {
        calls.push('first')
        onCleanup(() => {
          calls.push('late')
        })
        stop()
      })
      onCleanup(() => {
        calls.push('root')
      })
      stop = createEffect(() => () => {
        calls.push('manual')
      })
      createEffect(() => () => {
        calls.push('last')
      })
      onMount(() => {
        createEffect(() => () => {
          calls.push('mounted')
        })
        return () => {
          calls.push('unmount')
        }
      })
    })
    list.dispose()
    expect(calls).toEqual(['unmount', 'mounted', 'first', 'manual', 'last', 'late', 'root'])
  })

  it('ignores a post-render effect created during cleanup until earlier siblings are drained', () => {
    const calls: string[] = []
    const list = mountRow(() => {
      createEffect(() => () => {
        calls.push('first')
        createEffect(() => () => {
          calls.push('late effect')
        })
      })
      createEffect(() => () => {
        calls.push('second')
      })
      onCleanup(() => {
        calls.push('root')
      })
    })
    list.dispose()
    expect(calls).toEqual(['first', 'second', 'late effect', 'root'])
    list.dispose()
    expect(calls).toHaveLength(4)
  })

  it('finishes graph cleanup in order when a sibling is stopped and several cleanups fail', () => {
    const calls: string[] = []
    const first = new Error('first failure')
    const last = new Error('last failure')
    const source = createSignal(0)
    let stopThird!: () => void
    let runs = 0
    const list = mountRow(() => {
      onCleanup(() => {
        calls.push('root')
      })
      createEffect(() => () => {
        calls.push('a')
        stopThird()
      })
      onCleanup(() => {
        calls.push('middle')
      })
      createEffect(() => () => {
        calls.push('b')
        throw first
      })
      stopThird = createEffect(() => () => {
        calls.push('c')
      })
      createEffect(() => {
        source()
        runs++
        return () => {
          calls.push('d')
          throw last
        }
      })
    })
    expect(list.dispose).toThrow(first)
    expect(calls).toEqual(['a', 'c', 'b', 'd', 'middle', 'root'])
    batch(() => source(1))
    expect(runs).toBe(1)
    expect(list.dispose).not.toThrow()
    stopThird()
    expect(calls).toHaveLength(6)
  })

  it.each([false, true])(
    'supports early stops, nested scopes and late mounts (scope %s)',
    nested => {
      const calls: string[] = []
      let first!: () => void
      const list = mountRow(() => {
        onCleanup(() => {
          calls.push('root')
        })
        first = createEffect(() => () => {
          calls.push('first')
        })
        const inner = () => {
          createEffect(() => () => {
            calls.push('second')
          })
        }
        if (nested) effectScope(inner)
        else inner()
        const removed = createEffect(() => () => {
          calls.push('removed')
        })
        createEffect(() => () => {
          calls.push('last')
        })
        removed()
        onMount(() => {
          calls.push('mounted')
          return () => {
            calls.push('unmounted')
          }
        })
      })
      first()
      first()
      list.dispose()
      expect(calls).toEqual(['removed', 'mounted', 'first', 'unmounted', 'second', 'last', 'root'])
    },
  )

  it('allows stopped callbacks to move with cleanup-list compaction after a row has mounted', () => {
    const calls: number[] = []
    const stops: Array<() => void> = []
    const list = mountRow(() => {
      for (let k = 0; k < 10; k++) {
        stops.push(
          createEffect(() => () => {
            calls.push(k)
          }),
        )
      }
    })
    for (const k of [1, 2, 4, 6, 8, 3, 7]) stops[k]!()
    list.dispose()
    expect(calls).toEqual([1, 2, 4, 6, 8, 3, 7, 0, 5, 9])
  })

  it('keeps a nested explicit root independent of the isolated row', () => {
    const source = createSignal('one')
    const seen: string[] = []
    let child!: { dispose(): void }
    const list = mountRow(el => {
      child = createRoot(() =>
        createEffect(() => {
          seen.push(source())
        }),
      )
      bindClass(el, source)
      bindProperty(el, 'textContent', source)
    })
    try {
      list.dispose()
      batch(() => source('two'))
      expect(seen).toEqual(['one', 'two'])
    } finally {
      child.dispose()
    }
  })

  it('preserves ordinary getters, text identity and DOM repair for two live bindings', () => {
    const version = createSignal(0)
    const calls: unknown[] = []
    let target!: HTMLElement
    let stop!: () => void
    function getter(this: unknown) {
      calls.push(this, arguments.length)
      version()
      return 'ok'
    }
    const list = mountRow(el => {
      target = el
      stop = bindClass(el, getter)
      bindProperty(el, 'textContent', getter)
    })
    try {
      const original = target.firstChild
      batch(() => version(1))
      expect(target.firstChild).toBe(original)
      stop()
      target.textContent = 'external'
      target.className = 'external'
      batch(() => version(2))
      expect(target.textContent).toBe('ok')
      expect(target.className).toBe('external')
      expect(calls).toEqual(Array.from({ length: 5 }, () => [undefined, 0]).flat())
    } finally {
      list.dispose()
      stop()
    }
  })

  it.skipIf(!collect).each([false, true])(
    'releases binding targets despite retained stop handles (manual %s)',
    async manual => {
      const source = createSignal('one')
      const stops: Array<() => void> = []
      let element!: WeakRef<HTMLElement>
      let root!: WeakRef<object>
      const list = mountRow(() => {
        const detached = document.createElement('span')
        root = new WeakRef(getCurrentRoot()!)
        element = new WeakRef(detached)
        stops.push(bindClass(detached, source), bindProperty(detached, 'textContent', source))
      })
      try {
        if (manual) for (const stop of stops) stop()
        else list.dispose()
        await collectGarbage()
        expect(element.deref()).toBeUndefined()
        if (!manual) expect(root.deref()).toBeUndefined()
        batch(() => source('two'))
        for (const stop of stops) stop()
      } finally {
        list.dispose()
      }
    },
  )

  it('unlinks first, last and singleton listeners across unrelated cleanup boundaries', () => {
    const calls: string[] = []
    const list = mountRow(el => {
      const native = el.removeEventListener.bind(el)
      el.removeEventListener = (name, fn, options) => {
        calls.push(name)
        native(name, fn, options)
      }
      const listen = (key: string) => addEventListener(el, key, () => {}, false)
      const remove = (key: string) => addEventListener(el, key, null, false)
      listen('a')
      listen('b')
      listen('c')
      onCleanup(() => {
        calls.push('first boundary')
      })
      listen('d')
      onCleanup(() => {
        calls.push('second boundary')
      })
      listen('e')
      listen('f')
      remove('a')
      remove('d')
      remove('f')
      listen('g')
      remove('b')
    })
    list.dispose()
    expect(calls).toEqual(['a', 'd', 'f', 'b', 'g', 'e', 'second boundary', 'first boundary', 'c'])
  })
})
