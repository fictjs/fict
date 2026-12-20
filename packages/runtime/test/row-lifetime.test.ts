/// <reference lib="es2021.weakref" />
import { describe, expect, it, vi } from 'vitest'

import { batch, createEffect, createRoot, onCleanup, onMount, untrack } from '../src/index'
import { createSignal, effectScope } from '../src/advanced'
import {
  __fictRowEvent,
  __fictRowText,
  addEventListener,
  bindClass,
  bindProperty,
  createKeyedList,
} from '../src/internal'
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
  it.skipIf(!collect)(
    'does not rebuild the row index after disposal during failed removal',
    async () => {
      const destroyed: number[] = []
      let row!: WeakRef<Node>
      let owner!: WeakRef<object>
      function mount() {
        const host = document.createElement('div')
        const items = createSignal([1, 2, 3])
        const failure = new Error('disposed while removing a row')
        const list = createKeyedList<number>(
          items,
          id => id,
          item => {
            const id = item()
            const el = document.createElement('span')
            if (id === 2) {
              row = new WeakRef(el)
              owner = new WeakRef(getCurrentRoot()!)
            }
            onCleanup(() => {
              destroyed.push(id)
              if (id === 1) {
                list.dispose()
                throw failure
              }
            })
            return el
          },
        )
        host.append(list.marker)
        list.flush?.()
        expect(() => batch(() => items([2, 3, 4]))).toThrow(failure)
        expect(host.childNodes).toHaveLength(0)
        return list
      }
      const list = mount()
      expect(destroyed).toEqual([1, 2, 3, 4])
      await collectGarbage()
      expect(row.deref()).toBeUndefined()
      expect(owner.deref()).toBeUndefined()
      expect(list.dispose).not.toThrow()
    },
  )

  it('preserves the listener slot when the first read follows cleanup compaction', () => {
    const node = document.createElement('button')
    const handle = vi.fn((input: string) => [input, getCurrentRoot()])
    const calls: unknown[] = []
    const old = createRoot(() => {
      const stops = Array.from({ length: 12 }, () => createEffect(() => {}))
      const owner = getCurrentRoot()
      onCleanup(() => calls.push(Reflect.get(node, '$$click')))
      __fictRowEvent(node, 'click', handle, 'first')
      onCleanup(() => calls.push(Reflect.get(node, '$$click')))
      for (const stop of stops) stop()
      return owner
    })
    const saved = Reflect.get(node, '$$click') as EventListener
    expect(Reflect.get(node, '$$click')).toBe(saved)
    old.dispose()
    expect(calls).toEqual([saved, undefined])
    expect(Reflect.get(node, '$$click')).toBeUndefined()
    saved(new Event('click'))
    expect(handle).toHaveReturnedWith(['first', old.value])
  })

  it('ignores a host property named onDispose during both effect passes', () => {
    const read = vi.fn(() => {
      throw new Error('not an effect')
    })
    const cleanup = vi.fn()
    const list = mountRow(node => {
      Object.defineProperty(node, 'onDispose', { get: read })
      __fictRowEvent(node, 'click', () => {}, 1)
      createEffect(() => () => {
        cleanup()
      })
    })
    list.dispose()
    expect(read).not.toHaveBeenCalled()
    expect(cleanup).toHaveBeenCalledTimes(1)
  })

  it.skipIf(!collect)('releases an unread listener and its owner on a retained host', async () => {
    const node = document.createElement('button')
    let input!: WeakRef<object>
    let callback!: WeakRef<object>
    let owner!: WeakRef<object>
    const mount = () =>
      createRoot(() => {
        const item = {}
        const handle = (value: object) => {
          void value
        }
        input = new WeakRef(item)
        callback = new WeakRef(handle)
        owner = new WeakRef(getCurrentRoot()!)
        __fictRowEvent(node, 'click', handle, item)
      })
    mount().dispose()
    await collectGarbage()
    expect(input.deref()).toBeUndefined()
    expect(callback.deref()).toBeUndefined()
    expect(owner.deref()).toBeUndefined()
    expect(Reflect.get(node, '$$click')).toBeUndefined()
  })

  it.skipIf(!collect)('releases replaced row handlers after cleanup-list compaction', async () => {
    const node = document.createElement('button')
    let callback!: WeakRef<object>
    let input!: WeakRef<object>
    const old = createRoot(() => {
      const stops = Array.from({ length: 12 }, () => createEffect(() => {}))
      const value = {}
      const handle = (item: object) => {
        void item
      }
      callback = new WeakRef(handle)
      input = new WeakRef(value)
      __fictRowEvent(node, 'click', handle, value)
      onCleanup(() => {})
      for (const stop of stops) stop()
    })
    const live = vi.fn()
    const current = createRoot(() => __fictRowEvent(node, 'click', live, 7))
    try {
      await collectGarbage()
      expect(input.deref()).toBeUndefined()
      expect(callback.deref()).toBeUndefined()
      old.dispose()
      const invoke = Reflect.get(node, '$$click') as EventListener
      invoke(new Event('click'))
      expect(live).toHaveBeenCalledWith(7)
    } finally {
      old.dispose()
      current.dispose()
    }
  })

  it('keeps the remaining render effects in order when cleanup cancels earlier row listeners', () => {
    const calls: string[] = []
    const nodes = Array.from({ length: 12 }, () => document.createElement('button'))
    const handle = (index: number) => calls.push(String(index))
    const list = mountRow(() => {
      nodes.forEach((node, index) => __fictRowEvent(node, 'click', handle, index))
      createEffect(() => () => {
        calls.push('first')
        for (const node of nodes) addEventListener(node, 'click', null, true)
      })
      createEffect(() => () => {
        calls.push('second')
      })
      onCleanup(() => {
        calls.push('root')
      })
    })
    list.dispose()
    expect(calls).toEqual(['first', 'second', 'root'])
    for (const node of nodes) expect(Reflect.get(node, '$$click')).toBeUndefined()
  })

  it.skipIf(!collect).each([false, true])(
    'releases a delegated input while retaining the DOM target (read = %s)',
    async read => {
      const node = document.createElement('button') as HTMLButtonElement & {
        $$click?: EventListener
      }
      let reference!: WeakRef<object>
      const owner = createRoot(() => {
        const input = { item: 1 }
        reference = new WeakRef(input)
        __fictRowEvent(node, 'click', () => {}, input)
      })
      if (read) node.$$click!(new Event('click'))
      owner.dispose()
      await collectGarbage()
      expect(reference.deref()).toBeUndefined()
      expect(node.$$click).toBeUndefined()
    },
  )

  it.skipIf(!collect)('does not retain a coerced text value in a live writer', async () => {
    const version = createSignal(0)
    let initial!: WeakRef<object>
    const list = mountRow(el => {
      __fictRowText(
        el,
        () => {
          const current = version()
          const value = { toString: () => String(current) }
          if (!current) initial = new WeakRef(value)
          return value
        },
        null,
      )
    })
    try {
      expect(list.startMarker.nextSibling?.textContent).toBe('0')
      await collectGarbage()
      expect(initial.deref()).toBeUndefined()
      batch(() => version(1))
      expect(list.startMarker.nextSibling?.textContent).toBe('1')
    } finally {
      list.dispose()
    }
  })

  it.skipIf(!collect)('releases a discarded first source while its row stays mounted', async () => {
    const revision = createSignal(0)
    let source = createSignal({ label: 'before' })
    const old = new WeakRef(source())
    const list = mountRow(el => {
      __fictRowText(el, () => source().label + revision(), null)
    })
    try {
      source = createSignal({ label: 'after' })
      batch(() => revision(1))
      await collectGarbage()
      expect(old.deref()).toBeUndefined()
      batch(() => source({ label: 'updated' }))
      expect(list.startMarker.nextSibling?.textContent).toBe('updated1')
    } finally {
      list.dispose()
    }
  })

  it.skipIf(!collect)(
    'releases an uncaptured row reader while the keyed block stays live',
    async () => {
      const rows = createSignal([{ id: 1 }])
      let weak!: WeakRef<() => { id: number }>
      const holder = document.createElement('div')
      const list = createKeyedList<{ id: number }>(
        rows,
        row => row.id,
        item => {
          weak = new WeakRef(item)
          return document.createTextNode(String(untrack(() => item().id)))
        },
      )
      try {
        holder.append(list.marker)
        list.flush?.()
        expect(typeof weak.deref()).toBe('function')
        const text = holder.firstChild?.nextSibling
        await collectGarbage()
        expect(weak.deref()).toBeUndefined()
        batch(() => rows([{ id: 1 }, { id: 2 }]))
        expect(holder.textContent).toBe('12')
        expect(holder.firstChild?.nextSibling).toBe(text)
      } finally {
        list.dispose()
      }
    },
  )

  it('keeps a detached item reader live through late subscription, retries and removal', () => {
    const rows = createSignal([{ id: 1, value: 'first' }])
    const values: string[] = []
    let captured!: { (): { id: number; value: string }; (row: { id: number; value: string }): void }
    const holder = document.createElement('div')
    const list = createKeyedList<{ id: number; value: string }>(
      rows,
      row => row.id,
      item => {
        const { id } = item()
        if (id === 9) throw new Error('reject staged row')
        if (id === 1) captured = item
        return document.createTextNode(String(id))
      },
    )
    let stop: (() => void) | undefined
    try {
      holder.append(list.marker)
      list.flush?.()
      const reader = captured
      expect(reader.length).toBe(1)
      batch(() => rows([{ id: 1, value: 'before' }]))
      expect(reader().value).toBe('before')
      stop = createEffect(() => {
        values.push(reader().value)
      })
      batch(() => rows([{ id: 1, value: 'changed' }]))
      expect(values).toEqual(['before', 'changed'])
      expect(() =>
        batch(() =>
          rows([
            { id: 1, value: 'staged' },
            { id: 9, value: 'fail' },
          ]),
        ),
      ).toThrow('reject staged row')
      expect(reader().value).toBe('changed')
      batch(() => rows([{ id: 1, value: 'retry' }]))
      expect(captured).toBe(reader)
      expect(values[values.length - 1]).toBe('retry')
      batch(() => rows([]))
      batch(() => rows([{ id: 1, value: 'replacement' }]))
      expect(captured).not.toBe(reader)
      expect(reader().value).toBe('retry')
      batch(() => reader({ id: 1, value: 'standalone' }))
      expect(values[values.length - 1]).toBe('standalone')
      expect(captured().value).toBe('replacement')
    } finally {
      stop?.()
      list.dispose()
    }
  })

  it.skipIf(!collect)('does not keep the row root or DOM through a captured reader', async () => {
    let captured!: () => number
    let element!: WeakRef<HTMLElement>
    let owner!: WeakRef<object>
    const holder = document.createElement('div')
    const list = createKeyedList(
      () => [42],
      n => n,
      item => {
        captured = item
        const el = document.createElement('span')
        element = new WeakRef(el)
        owner = new WeakRef(getCurrentRoot()!)
        return el
      },
    )
    holder.append(list.marker)
    list.flush?.()
    expect(captured()).toBe(42)
    list.dispose()
    await collectGarbage()
    expect(element.deref()).toBeUndefined()
    expect(owner.deref()).toBeUndefined()
    expect(captured()).toBe(42)
  })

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

  it('revokes the registration before a cleanup stops itself and throws', () => {
    const source = createSignal(0)
    const seen: number[] = []
    const failure = new Error('cleanup')
    let stop!: () => void
    const list = mountRow(() => {
      stop = createEffect(() => {
        seen.push(source())
        return () => {
          stop()
          seen.push(-1)
          throw failure
        }
      })
    })
    expect(stop).toThrow(failure)
    stop()
    batch(() => source(1))
    list.dispose()
    expect(seen).toEqual([0, -1])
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
