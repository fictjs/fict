import { describe, expect, it } from 'vitest'

import { batch, createEffect, onCleanup, onDestroy } from '../src/index'
import { createSignal } from '../src/advanced'
import { createKeyedList } from '../src/list-helpers'

describe('keyed list disposal errors', () => {
  it.each([
    { multiple: false, focus: false },
    { multiple: false, focus: true },
    { multiple: true, focus: false },
    { multiple: true, focus: true },
  ])('stops a swap on disposal (multiple=$multiple, focus=$focus)', ({ multiple, focus }) => {
    const host = document.body.appendChild(document.createElement('div'))
    const items = createSignal([1, 2, 3, 4])
    const destroyed: number[] = []
    const list = createKeyedList<number>(
      items,
      x => x,
      item => {
        const field = document.createElement('input')
        const id = item()
        onDestroy(() => {
          destroyed.push(id)
        })
        return multiple ? [field, document.createTextNode('!')] : field
      },
    )
    try {
      host.append(list.marker)
      list.flush?.()
      Object.defineProperty(host, 'moveBefore', { value: undefined })
      if (focus) host.querySelector('input')!.focus()
      const insert = host.insertBefore.bind(host)
      let moves = 0
      host.insertBefore = (node, anchor) => {
        moves++
        const result = insert(node, anchor)
        list.dispose()
        return result
      }
      batch(() => items([4, 2, 3, 1]))
      expect(moves).toBe(1)
      expect(host.childNodes.length).toBe(0)
      expect(destroyed.sort()).toEqual([1, 2, 3, 4])
    } finally {
      list.dispose()
      host.remove()
    }
  })

  it.each(['source', 'key', 'row'])(
    'stops an in-flight list effect disposed by its first %s callback',
    phase => {
      const container = document.createElement('div')
      const source = createSignal(0)
      let cleanups = 0
      let reads = 0
      const input = Object.defineProperty([1], 0, {
        get() {
          reads++
          return 1
        },
      })
      const list = createKeyedList(
        () => {
          source()
          onCleanup(() => {
            cleanups++
          })
          if (phase === 'source') list.dispose()
          return input
        },
        item => {
          if (phase === 'key') list.dispose()
          return item
        },
        () => {
          if (phase === 'row') list.dispose()
          return [document.createElement('span')]
        },
      )
      container.append(list.marker)
      list.flush?.()
      expect(cleanups).toBe(1)
      expect(reads).toBe(phase === 'source' ? 0 : 1)
      expect(container.childNodes).toHaveLength(0)
      batch(() => source(1))
      list.dispose()
      expect(cleanups).toBe(1)
    },
  )

  it('does not start a second list effect when the source flushes during startup', () => {
    const container = document.createElement('div')
    let runs = 0
    const source = createSignal([1])
    const list = createKeyedList(
      () => {
        if (++runs === 1) list.flush?.()
        return source()
      },
      id => id,
      () => [document.createElement('span')],
    )
    try {
      container.append(list.marker)
      list.flush?.()
      expect(runs).toBe(1)
      batch(() => source([2]))
      expect(runs).toBe(2)
      expect(container.children).toHaveLength(1)
    } finally {
      list.dispose()
    }
  })

  it('can retry a failed startup without duplicating the source subscription', () => {
    const container = document.createElement('div')
    const source = createSignal([1])
    let runs = 0
    const list = createKeyedList(
      () => {
        const items = source()
        if (++runs === 1) throw new Error('not ready')
        return items
      },
      id => id,
      item => [document.createTextNode(String(item()))],
    )
    try {
      container.append(list.marker)
      expect(list.flush).toThrow('not ready')
      list.flush?.()
      expect(container.textContent).toBe('1')
      batch(() => source([2]))
      expect(container.textContent).toBe('2')
      expect(runs).toBe(3)
    } finally {
      list.dispose()
    }
  })

  it.each([false, true])(
    'does not revive retired rows after a rejected clear (also reject individual removals: %s)',
    rejectRemoval => {
      const host = document.createElement('div')
      const items = createSignal([1, 2])
      const value = createSignal('a')
      const failure = new Error('clear failed')
      let live = 0
      const list = createKeyedList<number>(
        items,
        id => id,
        item => {
          const node = document.createElement('span')
          live++
          onDestroy(() => {
            live--
          })
          createEffect(() => {
            node.textContent = item() + value()
          })
          return [node]
        },
      )
      try {
        host.append(list.marker)
        list.flush?.()
        const replace = host.replaceChildren
        const remove = host.removeChild
        host.replaceChildren = () => {
          throw failure
        }
        if (rejectRemoval)
          host.removeChild = () => {
            throw new Error('removal failed')
          }
        expect(() => batch(() => items([]))).toThrow(failure)
        expect(live).toBe(0)
        if (!rejectRemoval) expect(host.textContent).toBe('')
        host.replaceChildren = replace
        host.removeChild = remove
        batch(() => items([1, 2]))
        batch(() => value('b'))
        expect(live).toBe(2)
        expect(host.textContent).toBe('1b2b')
      } finally {
        list.dispose()
      }
      expect(live).toBe(0)
    },
  )

  it('removes all rows and stops every row effect when one destroy callback throws', () => {
    const container = document.createElement('div')
    document.body.appendChild(container)
    const source = createSignal(0)
    const calls: number[] = []
    let runs = 0
    const failure = new Error('row cleanup failed')
    const list = createKeyedList(
      () => [1, 2, 3],
      item => item,
      item => {
        const id = item()
        const node = document.createElement('span')
        createEffect(() => {
          source()
          runs++
          node.textContent = String(id)
        })
        onDestroy(() => {
          calls.push(id)
          if (id === 1) throw failure
        })
        return node
      },
    )
    container.append(list.marker)
    list.flush?.()

    try {
      expect(runs).toBe(3)
      expect(() => list.dispose()).toThrow(failure)
      expect(calls).toEqual([1, 2, 3])
      expect(container.childNodes).toHaveLength(0)
      batch(() => source(1))
      expect(runs).toBe(3)
      expect(() => list.dispose()).not.toThrow()
    } finally {
      list.dispose()
      container.remove()
    }
  })

  it.each([{ nextItems: [] }, { nextItems: [3, 4] }])(
    'commits removal and can update again after a cleanup error ($nextItems)',
    ({ nextItems }) => {
      const container = document.createElement('div')
      document.body.append(container)
      const items = createSignal([1, 2, 3])
      const source = createSignal(0)
      const destroyed: number[] = []
      const runs = new Map<number, number>()
      const failure = new Error('row cleanup failed')
      const list = createKeyedList<number>(
        items,
        id => id,
        item => {
          const id = item()
          const node = document.createElement('span')
          createEffect(() => {
            source()
            runs.set(id, (runs.get(id) ?? 0) + 1)
            node.textContent = String(id)
          })
          onDestroy(() => {
            destroyed.push(id)
            if (id === 1) throw failure
          })
          return node
        },
      )
      container.append(list.marker)
      list.flush?.()
      try {
        expect(() => batch(() => items(nextItems))).toThrow(failure)
        expect(container.textContent).toBe(nextItems.join(''))
        expect(destroyed).toEqual(nextItems.length ? [1, 2] : [1, 2, 3])
        batch(() => source(1))
        expect(runs.get(1)).toBe(1)
        expect(runs.get(2)).toBe(1)
        batch(() => items([5]))
        expect(container.textContent).toBe('5')
      } finally {
        list.dispose()
        container.remove()
      }
    },
  )

  it('finishes a full clear and preserves the first thrown value across multiple failures', () => {
    const host = document.createElement('div')
    const items = createSignal([1, 2, 3])
    const released: number[] = []
    const list = createKeyedList<number>(
      items,
      id => id,
      read => {
        const id = read()
        onDestroy(() => {
          released.push(id)
          if (id === 1) throw undefined
          if (id === 2) throw new Error('secondary cleanup failure')
        })
        return document.createElement('i')
      },
    )
    host.append(list.marker)
    try {
      list.flush?.()
      let caught: unknown = 'no failure'
      try {
        batch(() => items([]))
      } catch (error) {
        caught = error
      }
      expect(caught).toBeUndefined()
      expect(released).toEqual([1, 2, 3])
      expect(host.children).toHaveLength(0)
      batch(() => items([4]))
      expect(host.children).toHaveLength(1)
    } finally {
      list.dispose()
    }
    expect(released).toEqual([1, 2, 3, 4])
  })

  it('still disposes row roots when the list effect cleanup throws', () => {
    const container = document.createElement('div')
    document.body.append(container)
    const failure = new Error('list effect cleanup failed')
    const destroyed: number[] = []
    const list = createKeyedList(
      () => {
        onCleanup(() => {
          throw failure
        })
        return [1, 2]
      },
      id => id,
      item => {
        const id = item()
        onDestroy(() => {
          destroyed.push(id)
        })
        return document.createElement('span')
      },
    )
    container.append(list.marker)
    list.flush?.()
    try {
      expect(() => list.dispose()).toThrow(failure)
      expect(destroyed).toEqual([1, 2])
      expect(container.childNodes).toHaveLength(0)
    } finally {
      list.dispose()
      container.remove()
    }
  })

  it('allows a row cleanup to dispose the enclosing list during removal', () => {
    const container = document.createElement('div')
    document.body.append(container)
    const items = createSignal([1, 2, 3])
    const destroyed: number[] = []
    const list = createKeyedList<number>(
      items,
      id => id,
      item => {
        const id = item()
        onDestroy(() => {
          destroyed.push(id)
          if (id === 1) list.dispose()
        })
        return document.createElement('span')
      },
    )
    container.append(list.marker)
    list.flush?.()
    try {
      expect(() => batch(() => items([3, 4]))).not.toThrow()
      expect(destroyed.sort()).toEqual([1, 2, 3, 4])
      expect(container.childNodes).toHaveLength(0)
    } finally {
      list.dispose()
      container.remove()
    }
  })
})
