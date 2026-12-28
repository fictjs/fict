import { describe, expect, it, vi } from 'vitest'

import { batch, createEffect, onDestroy, onMount } from '../src/index'
import { createSignal } from '../src/advanced'
import { createKeyedList } from '../src/list-helpers'
import { withHydration, __fictEnterHydration, __fictExitHydration } from '../src/hydration'

describe('keyed list update rollback', () => {
  it('retains single-node rows and focus after a rejected swap and subsequent edits', () => {
    const host = document.body.appendChild(document.createElement('div'))
    const items = createSignal([1, 2, 3, 4])
    const list = createKeyedList<number>(
      items,
      x => x,
      item => {
        const field = document.createElement('input')
        field.value = String(item())
        return field
      },
    )
    try {
      host.append(list.marker)
      list.flush?.()
      const fields = Array.from(host.querySelectorAll('input'))
      Object.defineProperty(host, 'moveBefore', { value: undefined })
      const insert = host.insertBefore.bind(host)
      const failure = new Error('second move')
      let moves = 0
      host.insertBefore = (node, anchor) => {
        const result = insert(node, anchor)
        if (++moves === 2) throw failure
        return result
      }
      expect(() => batch(() => items([4, 2, 3, 1]))).toThrow(failure)
      fields.forEach((node, i) => expect(host.children[i]).toBe(node))
      host.insertBefore = insert
      const active = fields[0]!
      active.value = 'draft'
      active.focus()
      active.setSelectionRange(1, 4, 'backward')
      for (const order of [
        [4, 2, 3, 1],
        [4, 2, 1, 3],
        [1, 2, 4, 3],
        [2, 4, 1],
      ]) {
        batch(() => items(order))
        order.forEach((id, i) => expect(host.children[i]).toBe(fields[id - 1]))
        expect(document.activeElement).toBe(active)
        expect([active.selectionStart, active.selectionEnd, active.selectionDirection]).toEqual([
          1,
          4,
          'backward',
        ])
      }
    } finally {
      list.dispose()
      host.remove()
    }
  })

  it('preserves a render error when a rejected row also fails effect cleanup', () => {
    const host = document.createElement('div')
    const items = createSignal([1])
    const tick = createSignal(0)
    const renderError = new Error('rejected row')
    const cleanupError = new Error('failed effect cleanup')
    const cleanups: string[] = []
    let runs = 0
    let reject = true
    const list = createKeyedList<number>(
      items,
      value => value,
      read => {
        if (read() === 2 && reject) {
          onDestroy(() => {
            cleanups.push('root')
          })
          createEffect(() => {
            tick()
            runs++
            return () => {
              cleanups.push('effect')
              throw cleanupError
            }
          })
          throw renderError
        }
        return document.createTextNode(String(read()))
      },
    )
    const report = vi.spyOn(console, 'error').mockImplementation(() => {})
    try {
      host.append(list.marker)
      list.flush?.()
      expect(() => batch(() => items([1, 2]))).toThrow(renderError)
      expect(report).toHaveBeenCalledWith(expect.any(String), cleanupError)
      expect(cleanups).toEqual(['effect', 'root'])
      batch(() => tick(1))
      expect(runs).toBe(1)
      reject = false
      batch(() => items([1, 2]))
      expect(host.textContent).toBe('12')
    } finally {
      report.mockRestore()
      list.dispose()
    }
  })

  it.each([2, 3])('finishes rollback if reporting a cleanup failure for row %i throws', id => {
    const host = document.createElement('div')
    const items = createSignal([1])
    const failure = new Error('rejected row')
    const secondary = new Error('cleanup failed')
    const live = new Set<number>()
    let reject = true
    const list = createKeyedList<number>(
      items,
      value => value,
      read => {
        const value = read()
        live.add(value)
        onDestroy(() => {
          live.delete(value)
          if (reject && value === id) throw secondary
        })
        if (reject && value === 3) throw failure
        return document.createTextNode(String(value))
      },
    )
    host.append(list.marker)
    list.flush?.()
    const first = list.startMarker.nextSibling
    const report = vi.spyOn(console, 'error').mockImplementation(() => {
      throw new Error('reporting failed')
    })
    try {
      expect(() => batch(() => items([1, 2, 3]))).toThrow(failure)
      expect(report).toHaveBeenCalledWith(expect.any(String), secondary)
      expect([...live]).toEqual([1])
      expect(host.textContent).toBe('1')
      reject = false
      batch(() => items([1, 2, 3]))
      expect(list.startMarker.nextSibling).toBe(first)
      expect(host.textContent).toBe('123')
      expect([...live]).toEqual([1, 2, 3])
    } finally {
      report.mockRestore()
      list.dispose()
    }
    expect(live.size).toBe(0)
  })

  it.each([true, false])('releases rejected DOM before retrying (startup = %s)', startup => {
    const host = document.createElement('div')
    const items = createSignal(startup ? [1, 2, 3] : [1])
    const tick = createSignal(0)
    let reads = 0
    const mounted: number[] = []
    const destroyed: number[] = []
    let reject = true
    const list = createKeyedList<number>(
      items,
      value => value,
      item => {
        const id = item()
        createEffect(() => {
          tick()
          reads++
        })
        onMount(() => {
          mounted.push(id)
        })
        onDestroy(() => {
          destroyed.push(id)
        })
        // A Document is a Node, but cannot be adopted into the host.
        if (id === 3 && reject) return [document.implementation.createHTMLDocument()]
        return [document.createTextNode(String(id))]
      },
    )
    try {
      host.append(list.marker)
      if (!startup) list.flush?.()
      const first = list.startMarker.nextSibling
      expect(() => {
        if (startup) list.flush?.()
        else batch(() => items([1, 2, 3]))
      }).toThrow()
      expect(destroyed).toEqual(startup ? [1, 2, 3] : [2, 3])
      expect(host.textContent).toBe(startup ? '' : '1')
      expect(mounted).toEqual(startup ? [] : [1])
      reads = 0
      batch(() => tick(1))
      expect(reads).toBe(startup ? 0 : 1)
      reject = false
      if (startup) list.flush?.()
      else batch(() => items([1, 2, 3]))
      expect(host.textContent).toBe('123')
      expect(mounted).toEqual([1, 2, 3])
      if (!startup) expect(list.startMarker.nextSibling).toBe(first)
      batch(() => items([]))
      reads = 0
      batch(() => tick(2))
      expect(reads).toBe(0)
    } finally {
      list.dispose()
    }
  })

  it('rebuilds an empty range after rejecting sparse duplicate rows during insertion', () => {
    const host = document.createElement('div')
    const items = createSignal<number[]>([])
    const keys: number[] = []
    const destroyed: number[] = []
    const mounted: number[] = []
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    const list = createKeyedList<number>(
      items,
      (value, index) => {
        keys.push(index)
        return Math.abs(value)
      },
      (read, position) => {
        const index = position()
        onMount(() => {
          mounted.push(index)
        })
        onDestroy(() => {
          destroyed.push(index)
        })
        const node = document.createElement('span')
        createEffect(() => {
          node.textContent = read() + '@' + position()
        })
        return node
      },
      true,
      undefined,
      undefined,
      true,
    )
    const insert = host.insertBefore.bind(host)
    const failure = new Error('inserted but rejected')
    const sparse = new Array<number>(5)
    sparse[1] = 7
    sparse[4] = -7
    try {
      host.append(list.marker)
      list.flush?.()
      host.insertBefore = (node, anchor) => {
        insert(node, anchor)
        throw failure
      }
      expect(() => batch(() => items(sparse))).toThrow(failure)
      expect(keys).toEqual([1, 4])
      expect(destroyed).toEqual([1, 4])
      expect(mounted).toEqual([])
      expect(host.childNodes).toHaveLength(2)
      expect(list.__duplicateKeyIdentitySize?.()).toBe(0)
      host.insertBefore = insert
      batch(() => items(sparse.slice()))
      expect(keys).toEqual([1, 4, 1, 4])
      expect(mounted).toEqual([1, 4])
      expect(host.textContent).toBe('7@1-7@4')
      const first = host.firstElementChild
      batch(() => items([-7, 7]))
      expect(host.firstElementChild).toBe(first)
      expect(host.textContent).toBe('-7@07@1')
      batch(() => items([]))
      expect(destroyed).toEqual([1, 4, 1, 4])
      expect(list.__duplicateKeyIdentitySize?.()).toBe(0)
    } finally {
      host.insertBefore = insert
      list.dispose()
      warn.mockRestore()
    }
  })

  it.each([true, false])('recovers surviving rows after a failed move (removal = %s)', removal => {
    const host = document.createElement('div')
    const items = createSignal([1, 2, 3])
    const destroyed: number[] = []
    const list = createKeyedList<number>(items, Math.abs, item => {
      const id = item()
      const node = document.createElement('span')
      createEffect(() => {
        node.textContent = String(item())
      })
      onDestroy(() => {
        destroyed.push(id)
      })
      return [node]
    })
    try {
      host.append(list.marker)
      list.flush?.()
      const [one, two, three] = Array.from(host.children)
      const insert = host.insertBefore.bind(host)
      const error = new Error('insertion failed')
      host.insertBefore = (node, anchor) => {
        if (node.textContent === '4') throw error
        return insert(node, anchor)
      }
      const next = removal ? [4, -3, -2] : [4, -3, -2, -1]
      expect(() => batch(() => items(next))).toThrow(error)
      expect(destroyed).toEqual(removal ? [1, 4] : [4])
      expect(host.textContent).toBe(removal ? '23' : '123')
      expect(host.lastElementChild).toBe(three)
      host.insertBefore = insert
      batch(() => items([1, 2, 3]))
      expect(host.textContent).toBe('123')
      expect(host.children[0] === one).toBe(!removal)
      expect(host.children[1]).toBe(two)
      expect(host.children[2]).toBe(three)
    } finally {
      list.dispose()
    }
  })

  it('starts cleanly when a host rejects both an update and its recovery moves', () => {
    const host = document.createElement('div')
    const items = createSignal([1, 2, 3])
    let live = 0
    const list = createKeyedList<number>(
      items,
      id => id,
      item => {
        live++
        onDestroy(() => {
          live--
        })
        return [document.createTextNode(String(item()))]
      },
    )
    try {
      host.append(list.marker)
      list.flush?.()
      const insert = host.insertBefore.bind(host)
      let calls = 0
      Object.defineProperty(host, 'moveBefore', { value: undefined })
      host.insertBefore = (node, anchor) => {
        if (++calls > 1) throw new Error(`move ${calls}`)
        return insert(node, anchor)
      }
      expect(() => batch(() => items([4, 3, 2, 1]))).toThrow('move 2')
      expect(calls).toBeGreaterThan(2)
      expect(live).toBe(0)
      expect(host.textContent).toBe('')
      host.insertBefore = insert
      batch(() => items([4, 3, 2, 1]))
      expect(live).toBe(4)
      expect(host.textContent).toBe('4321')
    } finally {
      list.dispose()
    }
    expect(live).toBe(0)
  })

  it('retains the previous DOM order and key ownership after an abandoned reorder', () => {
    const host = document.createElement('div')
    const items = createSignal([1, 2, 3, 4])
    const destroyed: number[] = []
    const list = createKeyedList<number>(
      items,
      id => {
        if (id === -1) throw new Error('failed key')
        return id
      },
      (item, index) => {
        const id = item()
        const node = document.createElement('span')
        createEffect(() => {
          node.textContent = `${id}@${index()} `
        })
        onDestroy(() => {
          destroyed.push(id)
        })
        return [node]
      },
      true,
      undefined,
      undefined,
      true,
    )
    try {
      host.append(list.marker)
      list.flush?.()
      const [one, two] = Array.from(host.children)
      batch(() => items([4, 2, 3, 1]))
      expect(() => batch(() => items([1, 5, 2, -1]))).toThrow('failed key')
      expect(destroyed).toEqual([5])
      expect(host.textContent).toBe('4@0 2@1 3@2 1@3 ')
      const sparse = [1, 0, 2, 5]
      delete sparse[1]
      batch(() => items(sparse))
      expect(host.textContent).toBe('1@0 2@2 5@3 ')
      expect(host.children[0]).toBe(one)
      expect(host.children[1]).toBe(two)
      expect(destroyed).toEqual([5, 4, 3])
      batch(() => items([2, 5, 1]))
      expect(host.textContent).toBe('2@0 5@1 1@2 ')
    } finally {
      list.dispose()
    }
    expect(destroyed).toEqual([5, 4, 3, 2, 5, 1])
  })

  it.each([false, true])(
    'rolls back the full initial order if a later row disposes the list (hydrating = %s)',
    hydrating => {
      const host = document.createElement('div')
      const pending = document.createDocumentFragment()
      const destroyed: number[] = []
      const mounted: number[] = []
      if (hydrating) __fictEnterHydration()
      const list = createKeyedList(
        () => [1, 2, 3],
        item => item,
        item => {
          const id = item()
          const node = document.createTextNode(String(id))
          pending.append(node)
          onMount(() => {
            mounted.push(id)
          })
          onDestroy(() => {
            destroyed.push(id)
          })
          if (id === 2) list.dispose()
          return [node]
        },
      )
      try {
        host.append(list.marker)
        if (hydrating) withHydration(host, () => list.flush?.())
        else list.flush?.()
        expect(host.childNodes).toHaveLength(0)
        expect(pending.childNodes).toHaveLength(0)
        expect(destroyed).toEqual([1, 2])
        expect(mounted).toEqual([])
      } finally {
        if (hydrating) __fictExitHydration()
        list.dispose()
      }
    },
  )

  it('releases earlier blocks when initial hydration fails partway through', () => {
    const host = document.createElement('div')
    document.body.append(host)
    const destroyed: number[] = []
    const failure = new Error('hydration render failed')
    __fictEnterHydration()
    const list = createKeyedList(
      () => [1, 2],
      id => id,
      item => {
        const id = item()
        onDestroy(() => {
          destroyed.push(id)
        })
        if (id === 2) throw failure
        return document.createElement('span')
      },
    )
    host.append(list.marker)
    try {
      expect(() => withHydration(host, () => list.flush?.())).toThrow(failure)
      expect(destroyed.sort()).toEqual([1, 2])
    } finally {
      __fictExitHydration()
      list.dispose()
      host.remove()
    }
  })
  it.each(['key', 'render'])(
    'releases staged blocks and preserves retained rows after a %s failure',
    phase => {
      const host = document.createElement('div')
      document.body.append(host)
      const items = createSignal([1, 2])
      const source = createSignal(0)
      const runs = new Map<number, number>()
      const destroyed: number[] = []
      const failure = new Error('rejected row')
      const list = createKeyedList<number>(
        items,
        id => {
          if (phase === 'key' && id === 4) throw failure
          return id
        },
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
          })
          if (phase === 'render' && id === 4) throw failure
          return node
        },
      )
      host.append(list.marker)
      list.flush?.()
      const first = host.querySelector('span')
      try {
        expect(() => batch(() => items([1, 3, 4]))).toThrow(failure)
        expect(host.textContent).toBe('12')
        expect(destroyed).toContain(3)
        batch(() => source(1))
        expect(runs.get(3)).toBe(1)
        batch(() => items([1, 5]))
        expect(host.textContent).toBe('15')
        expect(host.querySelector('span')).toBe(first)
      } finally {
        list.dispose()
        host.remove()
      }
    },
  )
})
