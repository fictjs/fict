import { describe, it, expect, beforeEach, vi } from 'vitest'

import { createEffect } from '../src/effect'
import { destroyRoot, getCurrentRoot, onDestroy, onMount, type RootContext } from '../src/lifecycle'
import {
  moveNodesBefore,
  removeNodes,
  insertNodesBefore,
  createKeyedList,
  toNodeArray,
  isNodeBetweenMarkers,
  createVersionedSignalAccessor,
} from '../src/list-helpers'
import { registerSelectValueSetter } from '../src/select-value'
import { batch, createSignal, effectWithCleanup, untrack } from '../src/signal'

const tick = () =>
  new Promise<void>(resolve =>
    typeof queueMicrotask === 'function'
      ? queueMicrotask(resolve)
      : Promise.resolve().then(resolve),
  )

describe('List Helpers', () => {
  let container: HTMLElement

  beforeEach(() => {
    container = document.createElement('div')
    document.body.appendChild(container)
  })

  it('distinguishes single DOM nodes with a length property from node arrays', () => {
    const rows = createSignal([1])
    const form = document.createElement('form')
    form.append(document.createElement('input'), document.createElement('input'))
    const text = document.createTextNode('four')
    const fragment = document.createDocumentFragment()
    const a = document.createElement('aside')
    const b = document.createElement('b')
    fragment.append(a, b)
    const c = document.createElement('span')
    const elements = [c]
    const list = createKeyedList<number>(
      rows,
      x => x,
      item => {
        switch (item()) {
          case 1:
            return form
          case 2:
            return text
          case 3:
            return fragment
          case 4:
            return elements
          default:
            return []
        }
      },
    )
    const verify = (...expected: Node[]) => {
      const actual = Array.from(container.childNodes).slice(1, -1)
      expect(actual.length).toBe(expected.length)
      expected.forEach((n, i) => expect(actual[i]).toBe(n))
    }
    try {
      container.append(list.marker)
      list.flush?.()
      verify(form)
      batch(() => rows([1, 2, 3, 4, 5]))
      verify(form, text, a, b, c)
      batch(() => rows([3, 2, 1, 4, 5]))
      verify(a, b, text, form, c)
      batch(() => rows([3, 4, 1, 2, 5]))
      verify(a, b, c, form, text)
      batch(() => rows([2, 5, 4]))
      verify(text, c)
      expect(form.parentNode).toBeNull()
      expect(form.length).toBe(2)
      expect(elements).toEqual([c])
      batch(() => rows([]))
      verify()
    } finally {
      list.dispose()
    }
  })

  it('preserves direct single nodes during key transfer and a failed staged render', () => {
    const rows = createSignal([1, 2])
    const a = document.createElement('input')
    const b = document.createTextNode('retained')
    const list = createKeyedList<number>(
      rows,
      x => x,
      item => {
        if (item() === 4) throw new Error('staged')
        return item() === 2 ? b : a
      },
    )
    try {
      container.append(list.marker)
      list.flush?.()
      a.focus()
      expect(() => batch(() => rows([3, 2, 4]))).toThrow('staged')
      expect(a.parentNode).toBe(container)
      expect(document.activeElement).toBe(a)
      batch(() => rows([3, 2]))
      expect(document.activeElement).toBe(a)
      expect(a.nextSibling).toBe(b)
      batch(() => rows([2]))
      expect(a.parentNode).toBeNull()
      expect(b.parentNode).toBe(container)
    } finally {
      list.dispose()
    }
  })

  it.each(['before', 'detached', 'after'])(
    'rolls back a rejected move without cloning a live row (%s)',
    phase => {
      const rows = createSignal([1, 2, 3])
      const suffix = createSignal('a')
      const list = createKeyedList<number>(
        rows,
        id => id,
        read => {
          const node = document.createElement('span')
          createEffect(() => {
            node.textContent = read() + suffix()
          })
          return node
        },
      )
      try {
        container.append(list.marker)
        list.flush?.()
        const first = container.firstElementChild!
        const failure = new Error('rejected move')
        let reject = true
        Object.defineProperty(container, 'moveBefore', {
          configurable: true,
          value(node: Node, anchor: Node | null) {
            if (node === first && reject) {
              reject = false
              if (phase === 'detached') container.removeChild(node)
              if (phase === 'after') container.insertBefore(node, anchor)
              throw failure
            }
            container.insertBefore(node, anchor)
          },
        })
        expect(() => batch(() => rows([3, 2, 1]))).toThrow(failure)
        expect(container.children).toHaveLength(3)
        expect(container.firstElementChild).toBe(first)
        expect(container.textContent).toBe('1a2a3a')
        batch(() => rows([3, 2, 1]))
        batch(() => suffix('b'))
        expect(container.lastElementChild).toBe(first)
        expect(container.textContent).toBe('3b2b1b')
      } finally {
        list.dispose()
      }
      expect(container.childNodes).toHaveLength(0)
    },
  )

  it('rolls back an append when the host throws after inserting the original row', () => {
    const rows = createSignal([1])
    const first = document.createElement('span')
    const second = document.createElement('span')
    const list = createKeyedList<number>(
      rows,
      id => id,
      read => (read() === 1 ? first : second),
    )
    const insert = container.insertBefore.bind(container)
    try {
      container.append(list.marker)
      list.flush?.()
      const failure = new Error('rejected append')
      let reject = true
      container.insertBefore = ((node: Node, anchor: Node | null) => {
        const result = insert(node, anchor)
        if (reject && node === second) {
          reject = false
          throw failure
        }
        return result
      }) as typeof container.insertBefore
      expect(() => batch(() => rows([1, 2]))).toThrow(failure)
      expect(container.children).toHaveLength(1)
      expect(container.firstElementChild).toBe(first)
      expect(second.parentNode).toBeNull()
      batch(() => rows([1, 2]))
      expect(container.children).toHaveLength(2)
      expect(container.lastElementChild).toBe(second)
    } finally {
      container.insertBefore = insert as typeof container.insertBefore
      list.dispose()
    }
  })

  it('tracks an adopted fallback clone for a directly returned node', () => {
    const rows = createSignal([1])
    const other = document.implementation.createHTMLDocument('foreign')
    const second = other.createElement('span')
    second.textContent = '2'
    const list = createKeyedList<number>(
      rows,
      x => x,
      item => (item() === 2 ? second : document.createTextNode(String(item()))),
    )
    const insert = container.insertBefore.bind(container)
    try {
      container.append(list.marker)
      list.flush?.()
      container.insertBefore = ((node: Node, anchor: Node | null) => {
        if (node === second) throw new Error('reject adopted node')
        return insert(node, anchor)
      }) as typeof container.insertBefore
      batch(() => rows([1, 2]))
      const clone = container.querySelector('span')
      expect(clone).not.toBeNull()
      expect(clone).not.toBe(second)
      expect(clone?.ownerDocument).toBe(document)
      expect(container.textContent).toBe('12')
      batch(() => rows([2, 1]))
      expect(list.startMarker.nextSibling).toBe(clone)
      expect(container.textContent).toBe('21')
      batch(() => rows([1]))
      expect(clone?.parentNode).toBeNull()
      expect(container.textContent).toBe('1')
    } finally {
      container.insertBefore = insert as typeof container.insertBefore
      list.dispose()
    }
  })

  it('accepts DOM nodes, virtual nodes and mixed children from the same row renderer', () => {
    const rows = createSignal([1, 2, 3])
    const list = createKeyedList<number>(
      rows,
      id => id,
      item => {
        if (item() === 1) return document.createTextNode('first')
        if (item() === 2) return { type: 'b', props: { children: 'second' } }
        return ['third', document.createTextNode('!')]
      },
    )
    try {
      container.append(list.marker)
      list.flush?.()
      expect(container.textContent).toBe('firstsecondthird!')
      const middle = container.querySelector('b')
      expect(middle?.textContent).toBe('second')
      batch(() => rows([3, 2, 1]))
      expect(container.textContent).toBe('third!secondfirst')
      expect(container.querySelector('b')).toBe(middle)
    } finally {
      list.dispose()
    }
  })

  it('snapshots map length once and reads sparse values before evaluating keys', () => {
    const calls: string[] = []
    const values = [10, 20, 30, 40]
    delete values[1]
    const source = new Proxy(values, {
      get(target, property, receiver) {
        calls.push(String(property))
        if (property === '0') target.push(50)
        return Reflect.get(target, property, receiver)
      },
    })
    const list = createKeyedList(
      () => source,
      (item, index) => {
        calls.push(`key-${index}`)
        if (index === 0) values[2] = 300
        return item
      },
      (item, index) => [document.createTextNode(`${index()}=${item()} `)],
      true,
      undefined,
      undefined,
      true,
    )
    try {
      container.append(list.marker)
      list.flush?.()
      expect(calls).toEqual(['length', '0', '2', '3', 'key-0', 'key-2', 'key-3'])
      expect(container.textContent).toBe('0=10 2=30 3=40 ')
    } finally {
      list.dispose()
    }
  })

  it('tracks only live entries as a dense list gains internal and trailing holes', () => {
    const rows = createSignal([1, 2, 3, 4, 5])
    const keys: number[] = []
    const list = createKeyedList<number>(
      rows,
      (item, index) => {
        keys.push(index)
        return item
      },
      (item, index) => {
        const node = document.createElement('span')
        createEffect(() => {
          node.textContent = `${item()}@${index()} `
        })
        return [node]
      },
      true,
      undefined,
      undefined,
      true,
    )
    try {
      container.append(list.marker)
      list.flush?.()
      const three = container.children[2]
      const sparse = [1, 2, 3, 4, 5]
      delete sparse[1]
      delete sparse[3]
      delete sparse[4]
      keys.length = 0
      batch(() => rows(sparse))
      expect(keys).toEqual([0, 2])
      expect(container.textContent).toBe('1@0 3@2 ')
      const trailing = [3, 1]
      trailing.length = 5
      keys.length = 0
      batch(() => rows(trailing))
      expect(keys).toEqual([0, 1])
      expect(container.textContent).toBe('3@0 1@1 ')
      expect(container.firstElementChild).toBe(three)
      const inherited = new Array<number>(5)
      Object.setPrototypeOf(inherited, Object.assign(Object.create(Array.prototype), { 3: 3 }))
      keys.length = 0
      batch(() => rows(inherited))
      expect(keys).toEqual([3])
      expect(container.textContent).toBe('3@3 ')
      expect(container.firstElementChild).toBe(three)
      keys.length = 0
      batch(() => rows(new Array<number>(5)))
      expect(keys).toEqual([])
      expect(container.children).toHaveLength(0)
      batch(() => rows([1, 2, 3]))
      expect(container.textContent).toBe('1@0 2@1 3@2 ')
    } finally {
      list.dispose()
    }
  })

  it('reads each key once when a duplicate prefix is followed by a reorder', () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined)
    const items = createSignal([1, 1, 2, 3])
    const calls: number[] = []
    const list = createKeyedList<number>(
      items,
      (item, index) => {
        calls.push(index)
        return item
      },
      () => [document.createElement('span')],
    )
    try {
      container.append(list.marker)
      list.flush?.()
      const [a, b, c, d] = Array.from(container.children)
      for (const order of [
        [1, 1, 3, 2],
        [1, 1, 3, 2],
      ]) {
        calls.length = 0
        warn.mockClear()
        batch(() => items(order))
        expect(calls).toEqual([0, 1, 2, 3])
        expect(warn).toHaveBeenCalledTimes(1)
        const expected = [a, b, d, c]
        expected.forEach((node, i) => expect(container.children[i]).toBe(node))
      }
    } finally {
      list.dispose()
      warn.mockRestore()
    }
  })

  it('updates signed zero values without replacing their keyed row and restores them on rollback', () => {
    const items = createSignal([0])
    let read!: () => number
    const list = createKeyedList<number>(
      items,
      value => {
        if (value === 2) throw new Error('failed key')
        return value
      },
      item => {
        if (item() === 0) read = item
        const node = document.createElement('span')
        createEffect(() => {
          node.textContent = String(1 / item())
        })
        return [node]
      },
    )
    try {
      container.append(list.marker)
      list.flush?.()
      const first = container.firstElementChild
      expect(first?.textContent).toBe('Infinity')
      batch(() => items([-0]))
      expect(first?.textContent).toBe('-Infinity')
      expect(() => batch(() => items([0, 2]))).toThrow('failed key')
      expect(read()).toBe(-0)
      batch(() => items([1, 0]))
      expect(container.children[1]).toBe(first)
      expect(first?.textContent).toBe('Infinity')
    } finally {
      list.dispose()
    }
  })

  it('does not republish unchanged NaN values or warn about a single NaN key', () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined)
    const items = createSignal([NaN])
    let reads = 0
    const list = createKeyedList<number>(
      items,
      value => value,
      item => {
        createEffect(() => {
          if (Number.isNaN(item())) reads++
        })
        return [document.createElement('span')]
      },
    )
    try {
      container.append(list.marker)
      list.flush?.()
      const first = container.firstElementChild
      batch(() => items([NaN]))
      batch(() => items([1, NaN]))
      expect(container.children[1]).toBe(first)
      expect(reads).toBe(1)
      expect(warn).not.toHaveBeenCalled()
    } finally {
      list.dispose()
      warn.mockRestore()
    }
  })

  it('stops the equal-length scan if the key getter disposes the list', () => {
    const items = createSignal([1, 2])
    const calls: number[] = []
    const list = createKeyedList<number>(
      items,
      item => {
        calls.push(item)
        if (item === 3) list.dispose()
        return item
      },
      () => [document.createElement('span')],
    )
    container.append(list.marker)
    list.flush?.()
    batch(() => items([3, 4]))
    expect(calls).toEqual([1, 2, 3])
    expect(container.childNodes).toHaveLength(0)
  })

  it('observes writes made before the first tracked item read, including same-object writes', () => {
    const row = { label: 'first' }
    const item = createVersionedSignalAccessor(row)
    expect(item()).toBe(row)
    row.label = 'before subscription'
    item(row)
    const seen: string[] = []
    const dispose = createEffect(() => {
      seen.push(item().label)
    })
    try {
      expect(seen).toEqual(['before subscription'])
      batch(() => {
        row.label = 'after subscription'
        item(row)
      })
      expect(seen).toEqual(['before subscription', 'after subscription'])
    } finally {
      dispose()
      container.remove()
    }
  })

  it('can begin tracking an item after an earlier untracked capture', () => {
    const item = createVersionedSignalAccessor('first')
    const tracking = createSignal(false)
    const seen: string[] = []
    const dispose = createEffect(() => {
      seen.push(tracking() ? item() : untrack(() => item()))
    })
    try {
      batch(() => item('untracked write'))
      expect(seen).toEqual(['first'])
      batch(() => tracking(true))
      batch(() => item('tracked write'))
      expect(seen).toEqual(['first', 'untracked write', 'tracked write'])
      batch(() => tracking(false))
      batch(() => item('unsubscribed write'))
      expect(seen).toEqual(['first', 'untracked write', 'tracked write', 'tracked write'])
      batch(() => tracking(true))
      expect(seen[seen.length - 1]).toBe('unsubscribed write')
    } finally {
      dispose()
      container.remove()
    }
  })

  it('allows a new observer after the previous item observer is disposed', () => {
    const item = createVersionedSignalAccessor(1)
    const first: number[] = []
    const disposeFirst = createEffect(() => {
      first.push(item())
    })
    disposeFirst()
    batch(() => item(2))
    const second: number[] = []
    const disposeSecond = createEffect(() => {
      second.push(item())
    })
    try {
      batch(() => item(3))
      expect(first).toEqual([1])
      expect(second).toEqual([2, 3])
    } finally {
      disposeSecond()
      container.remove()
    }
  })

  it.each([false, true])('clears and repopulates a range with outside siblings: %s', outside => {
    const items = createSignal([1, 2])
    const list = createKeyedList<number>(
      items,
      value => value,
      item => {
        const node = document.createElement('span')
        node.textContent = String(item())
        return [node]
      },
    )
    container.append(list.marker)
    list.flush?.()
    const start = container.firstChild!
    const end = container.lastChild!
    const before = document.createTextNode('before')
    const after = document.createTextNode('after')
    if (outside) {
      container.prepend(before)
      container.append(after)
    }
    try {
      batch(() => items([]))
      expect(start.parentNode).toBe(container)
      expect(start.nextSibling).toBe(end)
      expect(end.parentNode).toBe(container)
      expect(container.textContent).toBe(outside ? 'beforeafter' : '')
      batch(() => items([3, 4]))
      expect(container.textContent).toBe(outside ? 'before34after' : '34')
      if (outside) {
        expect(container.firstChild).toBe(before)
        expect(container.lastChild).toBe(after)
      }
    } finally {
      list.dispose()
      container.remove()
    }
  })

  it('keeps a sibling added by row cleanup while clearing the list', () => {
    const items = createSignal([1])
    const sibling = document.createTextNode('cleanup sibling')
    const list = createKeyedList<number>(
      items,
      value => value,
      () => {
        onDestroy(() => container.prepend(sibling))
        return [document.createElement('span')]
      },
    )
    container.append(list.marker)
    list.flush?.()
    try {
      batch(() => items([]))
      expect(container.firstChild).toBe(sibling)
      expect(container.textContent).toBe('cleanup sibling')
    } finally {
      list.dispose()
      container.remove()
    }
  })

  const splitList = (start: Comment, end: Comment) =>
    createKeyedList(
      () => [1],
      x => x,
      () => document.createTextNode('row'),
      false,
      start,
      end,
    )

  it('observes a split marker range in a shadow root only once', async () => {
    const host = document.createElement('div')
    const shadow = host.attachShadow({ mode: 'open' })
    const start = shadow.appendChild(document.createComment('start'))
    const end = document.createComment('end')
    const observe = vi.spyOn(MutationObserver.prototype, 'observe')
    const list = splitList(start, end)
    try {
      list.flush?.()
      expect(observe.mock.calls.filter(([target]) => target === shadow)).toHaveLength(1)
      expect(shadow.textContent).toBe('')
      shadow.append(end)
      await tick()
      expect(shadow.textContent).toBe('row')
    } finally {
      observe.mockRestore()
      list.dispose()
    }
  })

  it('stops observing immediately when an explicit flush connects a detached range', async () => {
    const parent = document.createElement('section')
    const start = parent.appendChild(document.createComment('start'))
    const end = document.createComment('end')
    const disconnect = vi.spyOn(MutationObserver.prototype, 'disconnect')
    const list = splitList(start, end)
    try {
      list.flush?.()
      await tick()
      expect(disconnect).not.toHaveBeenCalled()
      parent.append(end)
      list.flush?.()
      expect(parent.textContent).toBe('row')
      expect(disconnect).toHaveBeenCalledOnce()
      list.dispose()
      expect(disconnect).toHaveBeenCalledOnce()
    } finally {
      disconnect.mockRestore()
      list.dispose()
      container.remove()
    }
  })

  it('releases a partial observation and retries when watching a shadow root fails', async () => {
    const shadow = container.attachShadow({ mode: 'open' })
    const start = shadow.appendChild(document.createComment('start'))
    const end = document.createComment('end')
    const observe = MutationObserver.prototype.observe
    const disconnect = vi.spyOn(MutationObserver.prototype, 'disconnect')
    let fail = true
    const watch = vi.spyOn(MutationObserver.prototype, 'observe').mockImplementation(function (
      this: MutationObserver,
      node,
      options,
    ) {
      if (node === shadow && fail) throw new Error('rejected shadow')
      observe.call(this, node, options)
    })
    const list = splitList(start, end)
    try {
      expect(() => list.flush?.()).toThrow('rejected shadow')
      fail = false
      expect(disconnect).toHaveBeenCalledOnce()
      list.flush?.()
      await tick()
      shadow.append(end)
      await tick()
      expect(shadow.textContent).toBe('row')
    } finally {
      watch.mockRestore()
      disconnect.mockRestore()
      list.dispose()
      container.remove()
    }
  })

  it('still disposes pending markers if the connection observer throws on disconnect', () => {
    const start = container.appendChild(document.createComment('start'))
    const end = document.createComment('end')
    const list = splitList(start, end)
    list.flush?.()
    container.append(end)
    const disconnect = MutationObserver.prototype.disconnect
    const spy = vi.spyOn(MutationObserver.prototype, 'disconnect').mockImplementationOnce(function (
      this: MutationObserver,
    ) {
      disconnect.call(this)
      throw new Error('failed disconnect')
    })
    try {
      expect(() => list.dispose()).toThrow('failed disconnect')
      expect(container.childNodes).toHaveLength(0)
      list.dispose()
    } finally {
      spy.mockRestore()
      container.remove()
    }
  })

  it('renders keyed list inside ShadowRoot when available', async () => {
    if (!('attachShadow' in container)) return
    const host = document.createElement('div')
    const shadow = host.attachShadow({ mode: 'open' })
    document.body.appendChild(host)

    const items = createSignal([1, 2])
    const list = createKeyedList(
      () => items(),
      item => item,
      itemSig => {
        const span = document.createElement('span')
        createEffect(() => {
          span.textContent = String(itemSig())
        })
        return [span]
      },
      false,
    )

    shadow.appendChild(list.marker)
    list.flush?.()
    await tick()
    const read = () =>
      Array.from(shadow.querySelectorAll('span'))
        .map(node => node.textContent ?? '')
        .join('')
    expect(read()).toBe('12')

    items([1, 2, 3])
    await tick()
    expect(read()).toBe('123')

    list.dispose()
    host.remove()
  })

  describe('DOM Manipulation', () => {
    it('keeps DOM brand validation for public moves', () => {
      const host = document.createElement('div')
      const spoof = {
        nodeType: 1,
        nodeName: 'DIV',
        parentNode: host,
        nextSibling: null,
      } as unknown as Node
      expect(() => moveNodesBefore(host, [spoof], null)).toThrow(/Invalid node|E_NODE/)
    })

    it('moveNodesBefore moves nodes to correct position', () => {
      const div1 = document.createElement('div')
      div1.textContent = '1'
      const div2 = document.createElement('div')
      div2.textContent = '2'
      const div3 = document.createElement('div')
      div3.textContent = '3'

      container.appendChild(div1)
      container.appendChild(div2)
      container.appendChild(div3)

      expect(container.textContent).toBe('123')

      // Move div3 before div1
      moveNodesBefore(container, [div3], div1)
      expect(container.textContent).toBe('312')

      // Move div1 to the end
      moveNodesBefore(container, [div1], null)
      expect(container.textContent).toBe('321')
    })

    it('moveNodesBefore handles multiple nodes', () => {
      const div1 = document.createElement('div')
      div1.textContent = '1'
      const div2 = document.createElement('div')
      div2.textContent = '2'
      const div3 = document.createElement('div')
      div3.textContent = '3'

      container.appendChild(div1)
      container.appendChild(div2)
      container.appendChild(div3)

      // Move div2 and div3 before div1
      moveNodesBefore(container, [div2, div3], div1)
      expect(container.textContent).toBe('231')
    })

    it('moves a detached last child into its new parent', () => {
      const foreign = document.implementation.createHTMLDocument()
      const field = foreign.createElement('input')
      moveNodesBefore(container, [field], null)
      expect(container.lastChild).toBe(field)
      expect(field.ownerDocument).toBe(document)
    })

    it('moveNodesBefore skips if already in position', () => {
      const div1 = document.createElement('div')
      const div2 = document.createElement('div')
      container.appendChild(div1)
      container.appendChild(div2)

      // Try to move div1 before div2 (already in position)
      moveNodesBefore(container, [div1], div2)

      // Should not cause any DOM mutations
      expect(container.children[0]).toBe(div1)
      expect(container.children[1]).toBe(div2)
    })

    it('removeNodes removes all nodes from DOM', () => {
      const div1 = document.createElement('div')
      const div2 = document.createElement('div')
      container.appendChild(div1)
      container.appendChild(div2)

      expect(container.children.length).toBe(2)

      removeNodes([div1, div2])

      expect(container.children.length).toBe(0)
      expect(div1.parentNode).toBe(null)
      expect(div2.parentNode).toBe(null)
    })

    it('synchronizes each affected select once after all removals in first-seen order', () => {
      const calls: string[] = []
      const [a, b, c] = ['a', 'b', 'c'].map(name => {
        const select = document.createElement('select')
        select.append(new Option(), new Option())
        registerSelectValueSetter(select, () => calls.push(name + select.length))
        return select
      }) as [HTMLSelectElement, HTMLSelectElement, HTMLSelectElement]
      const detached = new Option()
      removeNodes([detached, c[0]!, a[1]!, b[0]!, a[0]!, c[1]!, b[1]!])
      expect(calls).toEqual(['c0', 'a0', 'b0'])
      const single = new Option()
      b.append(single)
      removeNodes([single])
      removeNodes([single])
      expect(calls).toEqual(['c0', 'a0', 'b0', 'b0'])
    })

    it('insertNodesBefore inserts nodes at correct position', () => {
      const anchor = document.createElement('div')
      anchor.textContent = 'anchor'
      container.appendChild(anchor)

      const div1 = document.createElement('div')
      div1.textContent = '1'
      const div2 = document.createElement('div')
      div2.textContent = '2'

      insertNodesBefore(container, [div1, div2], anchor)

      expect(container.textContent).toBe('12anchor')
    })

    it('removes a fallback clone if the host throws after forwarding and keeps the original error', () => {
      const host = document.createElement('div')
      const anchor = host.appendChild(document.createComment('end'))
      const original: Node = document.createElement('b')
      const failure = new Error('rejected original')
      const insert = host.insertBefore.bind(host)
      host.insertBefore = (node, before) => {
        if (node === original) throw failure
        insert(node, before)
        throw new Error('rejected clone')
      }
      expect(() => insertNodesBefore(host, [original], anchor)).toThrow(failure)
      expect([...host.childNodes]).toEqual([anchor])
    })

    it.each([false, true])(
      'rolls back unreturned clones without removing retained options (batch = %s)',
      batch => {
        const select = document.createElement('select')
        const retained = select.appendChild(document.createElement('option'))
        const original: Node = document.createElement('option')
        const failure = new Error('selection rejected')
        const insert = select.insertBefore.bind(select)
        select.insertBefore = (node, before) => {
          if (node === original) throw new Error('retry')
          return insert(node, before)
        }
        registerSelectValueSetter(
          select,
          vi.fn().mockImplementationOnce(() => {
            expect(select.options).toHaveLength(2)
            throw failure
          }),
        )
        expect(() =>
          insertNodesBefore(select, batch ? [retained, original] : [original], null),
        ).toThrow(failure)
        expect([...select.childNodes]).toEqual([retained])
      },
    )

    it('insertNodesBefore returns cloned fallback nodes that can be removed', () => {
      const anchor = document.createElement('div')
      anchor.textContent = 'anchor'
      container.appendChild(anchor)

      const div = document.createElement('div')
      div.textContent = 'clone'
      const originalInsertBefore = container.insertBefore.bind(container)

      container.insertBefore = ((node: Node, child: Node | null) => {
        if (node === div) {
          throw new Error('force clone fallback')
        }
        return originalInsertBefore(node, child)
      }) as typeof container.insertBefore

      try {
        const inserted = insertNodesBefore(container, [div], anchor)

        expect(inserted).toHaveLength(1)
        expect(inserted[0]).not.toBe(div)
        expect(inserted[0]?.textContent).toBe('clone')
        expect(container.textContent).toBe('cloneanchor')

        removeNodes(inserted)

        expect(container.textContent).toBe('anchor')
      } finally {
        container.insertBefore = originalInsertBefore as typeof container.insertBefore
      }
    })
  })

  describe('Utilities', () => {
    it('toNodeArray converts single node', () => {
      const div = document.createElement('div')
      const result = toNodeArray(div)

      expect(result).toEqual([div])
    })

    it('toNodeArray returns array as-is', () => {
      const div1 = document.createElement('div')
      const div2 = document.createElement('div')
      const array = [div1, div2]

      const result = toNodeArray(array)

      expect(result).toBe(array)
    })

    it('checks user-provided fragments before accepting claimed nodes', () => {
      const fragment = document.createDocumentFragment()
      const actual = fragment.appendChild(document.createTextNode('actual'))
      const claimed = document.createTextNode('claimed')
      Object.defineProperty(fragment, Symbol.for('fict:hydration-fragment-nodes'), {
        value: [claimed],
      })
      expect(toNodeArray(fragment)[0]).toBe(claimed)
      Object.defineProperty(fragment, 'nodeType', { value: 1 })
      expect(toNodeArray(fragment)[0]).toBe(actual)
    })

    it('toNodeArray converts DocumentFragment to array', () => {
      const frag = document.createDocumentFragment()
      const div1 = document.createElement('div')
      const div2 = document.createElement('div')
      frag.appendChild(div1)
      frag.appendChild(div2)

      const result = toNodeArray(frag)

      expect(result).toEqual([div1, div2])
    })

    it('flattens fragments among sibling nodes without detaching their children', () => {
      const fragment = document.createDocumentFragment()
      const text = document.createTextNode('child')
      const sibling = document.createElement('span')
      fragment.append(text)
      const input = [sibling, fragment, document.createDocumentFragment()]
      const result = toNodeArray(input)
      expect(result).toHaveLength(2)
      expect(result[0]).toBe(sibling)
      expect(result[1]).toBe(text)
      expect(text.parentNode).toBe(fragment)
    })

    it('toNodeArray creates primitive fallback text in provided ownerDocument', () => {
      const foreignDoc = document.implementation.createHTMLDocument('foreign-toNodeArray')
      const result = toNodeArray('hello', foreignDoc)

      expect(result.length).toBe(1)
      expect(result[0]).toBeInstanceOf(Text)
      expect((result[0] as Text).data).toBe('hello')
      expect(result[0]!.ownerDocument).toBe(foreignDoc)
    })

    it('isNodeBetweenMarkers detects node between markers', () => {
      const startMarker = document.createComment('start')
      const div1 = document.createElement('div')
      const div2 = document.createElement('div')
      const endMarker = document.createComment('end')

      container.appendChild(startMarker)
      container.appendChild(div1)
      container.appendChild(div2)
      container.appendChild(endMarker)

      expect(isNodeBetweenMarkers(div1, startMarker, endMarker)).toBe(true)
      expect(isNodeBetweenMarkers(div2, startMarker, endMarker)).toBe(true)
      expect(isNodeBetweenMarkers(startMarker, startMarker, endMarker)).toBe(false)
      expect(isNodeBetweenMarkers(endMarker, startMarker, endMarker)).toBe(false)
    })
  })

  describe('createKeyedList', () => {
    it('keeps the committed row attached when its replacement is rolled back', () => {
      const items = createSignal([1])
      const input = document.createElement('input')
      const destroyed: number[] = []
      const list = createKeyedList<number>(
        items,
        id => id,
        item => {
          const id = item()
          if (id === -1) throw new Error('rejected row')
          onDestroy(() => {
            destroyed.push(id)
          })
          return [input, document.createTextNode(String(id))]
        },
      )
      try {
        container.append(list.marker)
        list.flush?.()
        input.focus()
        expect(() => batch(() => items([2, -1]))).toThrow('rejected row')
        expect(destroyed).toEqual([2])
        expect(list.startMarker.nextSibling).toBe(input)
        expect(document.activeElement).toBe(input)
        expect(container.textContent).toBe('1')
        batch(() => items([3]))
        expect(container.textContent).toBe('3')
        expect(destroyed).toEqual([2, 1])
      } finally {
        list.dispose()
      }
    })

    it('preserves a focused DOM node transferred to a replacement key', () => {
      const items = createSignal([1, 2])
      const input = document.createElement('input')
      input.value = 'abc'
      const destroyed: number[] = []
      const list = createKeyedList<number>(
        items,
        id => id,
        item => {
          const id = item()
          onDestroy(() => {
            destroyed.push(id)
          })
          if (id === 2) return [document.createTextNode('second')]
          return [input, document.createTextNode(String(id))]
        },
      )
      try {
        container.append(list.marker)
        list.flush?.()
        input.focus()
        input.setSelectionRange(1, 2)
        batch(() => items([3, 2]))
        expect(list.startMarker.nextSibling).toBe(input)
        expect(document.activeElement).toBe(input)
        expect([input.selectionStart, input.selectionEnd]).toEqual([1, 2])
        expect(container.textContent).toBe('3second')
        expect(destroyed).toEqual([1])
        batch(() => items([2, 4]))
        expect(container.textContent).toBe('second4')
        expect(input.nextSibling?.textContent).toBe('4')
        expect(document.activeElement).toBe(input)
        expect(destroyed).toEqual([1, 3])
      } finally {
        list.dispose()
      }
    })

    it('keeps empty row scopes out of the root cleanup list', () => {
      const roots: RootContext[] = []
      const list = createKeyedList(
        () => [1, 2],
        id => id,
        () => {
          roots.push(getCurrentRoot()!)
          return [document.createElement('span')]
        },
      )
      try {
        container.append(list.marker)
        list.flush?.()
        expect(roots.map(root => root.cleanups.length)).toEqual([0, 0])
      } finally {
        list.dispose()
      }
    })

    it('releases raw effects when the row root ends before scope registration', () => {
      const stop = vi.fn()
      const list = createKeyedList(
        () => [1],
        id => id,
        () => {
          effectWithCleanup(() => {}, undefined, undefined, undefined, stop)
          destroyRoot(getCurrentRoot()!)
          return []
        },
      )
      container.append(list.marker)
      list.flush?.()
      list.dispose()
      expect(stop).toHaveBeenCalledOnce()
    })

    it('tracks an appended fallback clone without modifying caller-owned row arrays', () => {
      const items = createSignal([1])
      const second = document.createElement('span')
      second.textContent = '2'
      const frozen = [second]
      Object.freeze(frozen)
      const list = createKeyedList<number>(
        items,
        id => id,
        item => (item() === 2 ? frozen : [document.createTextNode(String(item()))]),
      )
      const original = container.insertBefore.bind(container)
      try {
        container.append(list.marker)
        list.flush?.()
        container.insertBefore = ((node: Node, anchor: Node | null) => {
          if (node === second) throw new Error('force clone fallback')
          return original(node, anchor)
        }) as typeof container.insertBefore
        batch(() => items([1, 2]))
        const clone = container.querySelector('span')
        expect(clone).not.toBe(second)
        expect(container.textContent).toBe('12')
        batch(() => items([2, 1]))
        expect(container.textContent).toBe('21')
        expect(list.startMarker.nextSibling).toBe(clone)
        batch(() => items([1]))
        expect(container.textContent).toBe('1')
        expect(clone?.parentNode).toBeNull()
        expect(frozen[0]).toBe(second)
      } finally {
        container.insertBefore = original as typeof container.insertBefore
        list.dispose()
      }
    })

    it('tracks the actual nodes of fragment rows through append, swap and removal', () => {
      const items = createSignal([1, 2])
      const list = createKeyedList<number>(
        items,
        id => id,
        item => {
          const fragment = document.createDocumentFragment()
          fragment.append(String(item()), '!')
          return [document.createTextNode('#'), fragment]
        },
      )
      try {
        container.append(list.marker)
        list.flush?.()
        const first = list.startMarker.nextSibling?.nextSibling
        batch(() => items([1, 2, 3]))
        expect(container.textContent).toBe('#1!#2!#3!')
        batch(() => items([3, 2, 1]))
        expect(container.textContent).toBe('#3!#2!#1!')
        expect(list.endMarker.previousSibling?.previousSibling).toBe(first)
        batch(() => items([2]))
        expect(container.textContent).toBe('#2!')
        expect(first?.parentNode).toBeNull()
      } finally {
        list.dispose()
      }
    })

    it('moves and removes the nodes that a row has now', () => {
      const items = createSignal([1, 2, 3])
      const ends: Comment[] = []
      const list = createKeyedList<number>(
        items,
        id => id,
        item => {
          const id = untrack(item)
          const row = document.createDocumentFragment()
          row.append('loading', (ends[id] = document.createComment('')))
          return row
        },
      )
      try {
        container.append(list.marker)
        list.flush?.()
        for (const id of [1, 2, 3]) {
          ends[id]!.previousSibling!.remove()
          const node = document.createElement('b')
          node.textContent = String(id)
          ends[id]!.before(node, '.')
        }
        const first = container.querySelector('b')
        batch(() => items([3, 2, 1]))
        expect(container.textContent).toBe('3.2.1.')
        batch(() => items([1, 3, 4, 2]))
        expect(container.textContent).toBe('1.3.loading2.')
        expect(container.querySelector('b')).toBe(first)
        batch(() => items([2, 4]))
        expect(container.textContent).toBe('2.loading')
        expect(first!.isConnected).toBe(false)
      } finally {
        list.dispose()
      }
    })

    it('keeps the nodes of each row when other code has moved the rows', () => {
      const items = createSignal([1, 2, 3])
      const list = createKeyedList<number>(
        items,
        id => id,
        item => {
          const node = document.createElement('b')
          node.textContent = String(item())
          return [node]
        },
      )
      try {
        container.append(list.marker)
        list.flush?.()
        const nodes = Array.from(container.children)
        // Like a drag and drop library, which reports the new order after the move.
        list.startMarker.after(nodes[2]!)
        batch(() => items([3, 1, 2]))
        expect(Array.from(container.children)).toEqual([nodes[2], nodes[0], nodes[1]])
        list.endMarker.before(nodes[2]!)
        batch(() => items([1, 2]))
        expect(Array.from(container.children)).toEqual([nodes[0], nodes[1]])
      } finally {
        list.dispose()
      }
    })

    it('creates list with initial items', async () => {
      const items = createSignal([
        { id: 1, name: 'Alice' },
        { id: 2, name: 'Bob' },
      ])

      const listBinding = createKeyedList(
        () => items(),
        item => item.id,
        (itemSig, indexSig) => {
          const div = document.createElement('div')
          createEffect(() => {
            div.textContent = `${itemSig().name}-${indexSig()}`
          })
          return [div]
        },
      )

      container.appendChild(listBinding.marker)
      listBinding.flush?.()

      await tick()

      expect(container.children.length).toBe(2)
      expect(container.children[0].textContent).toBe('Alice-0')
      expect(container.children[1].textContent).toBe('Bob-1')
    })

    it('dispatches to a receiver’s own map unless it is a plain Array', async () => {
      class Doubling extends Array<number> {
        override map<U>(
          fn: (value: number, index: number, array: number[]) => U,
          thisArg?: unknown,
        ): U[] {
          return Array.from(this, (value, index) => fn.call(thisArg, value * 2, index, this))
        }
      }
      // A store-style proxy binds inherited methods without changing the receiver family.
      const proxied = new Proxy([3, 4], {
        get(target, prop, receiver) {
          const value = Reflect.get(target, prop, receiver)
          return typeof value === 'function' ? value.bind(receiver) : value
        },
      })
      const items = createSignal<unknown>([1, 2])
      const start = document.createComment('')
      const end = document.createComment('')
      container.append(start, end)
      const destroyed: string[] = []
      const take = () => destroyed.splice(0).sort()
      const listBinding = createKeyedList(
        () => items() as number[],
        item => item,
        itemSig => {
          const span = document.createElement('span')
          span.textContent = String(itemSig())
          onDestroy(() => {
            destroyed.push(span.textContent!)
          })
          return [span]
        },
        false,
        start,
        end,
        true,
        'html',
        true,
      )
      listBinding.flush?.()
      await tick()
      const first = container.querySelector('span')
      expect(container.textContent).toBe('12')

      items([1, 2, 3])
      await tick()
      expect(container.textContent).toBe('123')
      expect(container.querySelector('span')).toBe(first)

      items({ map: (fn: (value: number) => Node[]) => [fn(7)] })
      await tick()
      expect(container.textContent).toBe('7')
      expect(take()).toEqual(['1', '2', '3'])

      items(Doubling.from([1, 2]))
      await tick()
      expect(container.textContent).toBe('24')
      expect(take()).toEqual(['7'])

      items(proxied)
      await tick()
      expect(container.textContent).toBe('34')
      expect(take()).toEqual(['2', '4'])
      expect(container.firstChild).toBe(start)
      expect(container.lastChild).toBe(end)

      listBinding.dispose()
      expect(container.textContent).toBe('')
      expect(take()).toEqual(['3', '4'])
    })

    it.each([true, false])('releases a custom map range exactly once (switch: %s)', switchBack => {
      const items = createSignal<unknown>({ map: (row: (value: number) => Node) => [row(7)] })
      const start = document.createComment('')
      const end = document.createComment('')
      container.append(start, end)
      const mounted: number[] = []
      const destroyed: number[] = []
      const list = createKeyedList(
        () => items() as number[],
        item => item,
        read => {
          const item = read()
          mounted.push(item)
          onDestroy(() => {
            destroyed.push(item)
            list.dispose()
          })
          return document.createTextNode(String(item))
        },
        false,
        start,
        end,
        true,
        'html',
        true,
      )
      list.flush?.()
      expect(container.textContent).toBe('7')
      if (switchBack) batch(() => items([8]))
      else list.dispose()
      expect(container.childNodes.length).toBe(0)
      list.dispose()
      expect(mounted).toEqual([7])
      expect(destroyed).toEqual([7])
    })

    it('preserves duplicate keyed items while warning in dev', async () => {
      const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => undefined)
      const items = createSignal([
        { id: 'a', name: 'A1' },
        { id: 'a', name: 'A2' },
        { id: 'b', name: 'B' },
      ])

      try {
        const listBinding = createKeyedList(
          () => items(),
          item => item.id,
          (itemSig, indexSig) => {
            const div = document.createElement('div')
            createEffect(() => {
              div.textContent = `${itemSig().name}-${indexSig()}`
            })
            return [div]
          },
        )

        container.appendChild(listBinding.marker)
        listBinding.flush?.()
        await tick()

        expect(Array.from(container.children).map(child => child.textContent)).toEqual([
          'A1-0',
          'A2-1',
          'B-2',
        ])
        expect(warnSpy).toHaveBeenCalledWith(
          expect.stringContaining('Duplicate key "a" detected in list rendering'),
        )

        const firstNode = container.children[0]
        const secondNode = container.children[1]
        const thirdNode = container.children[2]

        items([
          { id: 'a', name: 'A1 updated' },
          { id: 'a', name: 'A2 updated' },
          { id: 'b', name: 'B updated' },
        ])
        await tick()

        expect(Array.from(container.children).map(child => child.textContent)).toEqual([
          'A1 updated-0',
          'A2 updated-1',
          'B updated-2',
        ])
        expect(container.children[0]).toBe(firstNode)
        expect(container.children[1]).toBe(secondNode)
        expect(container.children[2]).toBe(thirdNode)

        listBinding.dispose()
      } finally {
        warnSpy.mockRestore()
      }
    })

    it('keeps the raw key distinct from the occurrence token when zero changes sign', () => {
      const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined)
      const items = createSignal([-1, 0, 2])
      const created: Array<string | number> = []
      const list = createKeyedList<number>(
        items,
        key => key,
        (_item, _index, key) => {
          created.push(key)
          return document.createElement('span')
        },
      )
      try {
        container.append(list.marker)
        list.flush?.()
        const [minusOne, zero, two] = Array.from(container.children)
        batch(() => items([0, -0, -1, 2]))
        const other = container.children[1]
        expect(created).toEqual([-1, 0, 2, -0])
        expect(other).not.toBe(zero)
        batch(() => items([-1, -0, 2, 0]))
        expect(Array.from(container.children)).toEqual([minusOne, zero, two, other])
        expect(container.children[1]).toBe(zero)
        expect(container.children[3]).toBe(other)
        batch(() => items([0, 2]))
        expect(list.__duplicateKeyIdentitySize?.()).toBe(0)
        batch(() => items([0, 0, 2]))
        expect(created).toEqual([-1, 0, 2, -0, 0])
        expect(container.children[0]).toBe(zero)
        expect(container.children[1]).not.toBe(other)
      } finally {
        list.dispose()
        warn.mockRestore()
      }
    })

    it('keeps repeated NaN keys distinct across rollback, reordering and removal', () => {
      const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined)
      const items = createSignal([NaN, 1, NaN])
      const list = createKeyedList<number>(
        items,
        id => {
          if (id === -1) throw new Error('failed key')
          return id
        },
        () => [document.createElement('span')],
      )
      try {
        container.append(list.marker)
        list.flush?.()
        const [first, one, second] = Array.from(container.children)
        expect(() => batch(() => items([NaN, NaN, NaN, 2, 2, -1]))).toThrow('failed key')
        expect(list.__duplicateKeyIdentitySize?.()).toBe(1)
        batch(() => items([1, NaN, NaN, NaN]))
        expect(container.children[0]).toBe(one)
        expect(container.children[1]).toBe(first)
        expect(container.children[2]).toBe(second)
        expect(container.children).toHaveLength(4)
        batch(() => items([NaN, 1]))
        expect(container.children[0]).toBe(first)
        expect(container.children[1]).toBe(one)
        expect(list.__duplicateKeyIdentitySize?.()).toBe(0)
      } finally {
        list.dispose()
        warn.mockRestore()
      }
    })

    it('rebuilds duplicate identities after both a unique patch and a full clear', () => {
      const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined)
      const items = createSignal([1])
      const list = createKeyedList<number>(
        items,
        id => id,
        () => document.createElement('span'),
      )
      try {
        container.append(list.marker)
        list.flush?.()
        for (const next of [[1], []]) {
          expect(list.__duplicateKeyIdentitySize?.()).toBe(0)
          batch(() => items([1, 1]))
          const second = container.children[1]
          expect(second).toBeDefined()
          expect(list.__duplicateKeyIdentitySize?.()).toBe(1)
          batch(() => items([2, 1, 1]))
          expect(container.children[2]).toBe(second)
          batch(() => items(next))
          expect(list.__duplicateKeyIdentitySize?.()).toBe(0)
        }
        warn.mockImplementationOnce(() => list.dispose())
        batch(() => items([1, 1]))
        expect(list.__duplicateKeyIdentitySize?.()).toBe(0)
        expect(container.children).toHaveLength(0)
      } finally {
        list.dispose()
        warn.mockRestore()
      }
    })

    it('stops an equal-key patch when a duplicate warning disposes the list', () => {
      const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined)
      const items = createSignal([1, 1, 2])
      const destroyed = vi.fn()
      const list = createKeyedList<number>(
        items,
        id => id,
        () => {
          onDestroy(destroyed)
          return document.createElement('span')
        },
      )
      try {
        container.append(list.marker)
        list.flush?.()
        expect(container.children).toHaveLength(3)
        warn.mockImplementationOnce(() => list.dispose())
        batch(() => items([1, 1, 2]))
        expect(destroyed).toHaveBeenCalledTimes(3)
        expect(container.childNodes).toHaveLength(0)
        expect(list.__duplicateKeyIdentitySize?.()).toBe(0)
      } finally {
        list.dispose()
        warn.mockRestore()
      }
    })

    it('prunes duplicate-key identities for keys that leave the list', async () => {
      const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => undefined)
      const items = createSignal([
        { id: 'a', name: 'A1' },
        { id: 'a', name: 'A2' },
      ])

      try {
        const listBinding = createKeyedList(
          () => items(),
          item => item.id,
          itemSig => {
            const div = document.createElement('div')
            createEffect(() => {
              div.textContent = itemSig().name
            })
            return [div]
          },
        )

        container.appendChild(listBinding.marker)
        listBinding.flush?.()
        await tick()
        expect(listBinding.__duplicateKeyIdentitySize?.()).toBe(1)

        // Churn through many renders, each with a fresh duplicated key plus
        // one stable duplicate pair: departed keys must not accumulate.
        for (let i = 0; i < 50; i++) {
          items([
            { id: `k${i}`, name: 'fresh-1' },
            { id: `k${i}`, name: 'fresh-2' },
            { id: 'dup', name: 'stable-1' },
            { id: 'dup', name: 'stable-2' },
          ])
          await tick()
        }
        expect(listBinding.__duplicateKeyIdentitySize?.()).toBe(2)

        // All duplicates gone: the map empties entirely.
        items([{ id: 'solo', name: 'only' }])
        await tick()
        expect(listBinding.__duplicateKeyIdentitySize?.()).toBe(0)

        listBinding.dispose()
      } finally {
        warnSpy.mockRestore()
      }
    })

    it('keeps index getter stable when needsIndex is false', async () => {
      const items = createSignal([{ id: 1, name: 'Alice' }])
      const reads: number[] = []

      const listBinding = createKeyedList(
        () => items(),
        item => item.id,
        (itemSig, indexSig) => {
          const div = document.createElement('div')
          createEffect(() => {
            const first = indexSig()
            const second = indexSig()
            reads.push(first, second)
            div.textContent = `${itemSig().name}-${first}-${second}`
          })
          return [div]
        },
        false,
      )

      container.appendChild(listBinding.marker)
      listBinding.flush?.()
      await tick()

      expect(container.children[0].textContent).toBe('Alice-0-0')
      expect(reads).toEqual([0, 0])

      items([{ id: 1, name: 'Alice Updated' }])
      await tick()

      expect(container.children[0].textContent).toBe('Alice Updated-0-0')
      expect(reads).toEqual([0, 0, 0, 0])
    })

    it('updates items reactively', async () => {
      const items = createSignal([
        { id: 1, name: 'Alice' },
        { id: 2, name: 'Bob' },
      ])

      const listBinding = createKeyedList(
        () => items(),
        item => item.id,
        (itemSig, indexSig) => {
          const div = document.createElement('div')
          createEffect(() => {
            div.textContent = `${itemSig().name}-${indexSig()}`
          })
          return [div]
        },
      )

      container.appendChild(listBinding.marker)
      listBinding.flush?.()

      await tick()

      // Update item content
      items([
        { id: 1, name: 'Alice Updated' },
        { id: 2, name: 'Bob' },
      ])

      await tick()

      expect(container.children[0].textContent).toBe('Alice Updated-0')
      expect(container.children[1].textContent).toBe('Bob-1')
    })

    it('adds new items', async () => {
      const items = createSignal([{ id: 1, name: 'Alice' }])

      const listBinding = createKeyedList(
        () => items(),
        item => item.id,
        (itemSig, indexSig) => {
          const div = document.createElement('div')
          createEffect(() => {
            div.textContent = `${itemSig().name}-${indexSig()}`
          })
          return [div]
        },
      )

      container.appendChild(listBinding.marker)
      listBinding.flush?.()

      await tick()

      expect(container.children.length).toBe(1)

      // Add new item
      items([
        { id: 1, name: 'Alice' },
        { id: 2, name: 'Bob' },
      ])

      await tick()

      expect(container.children.length).toBe(2)
      expect(container.children[1].textContent).toBe('Bob-1')
    })

    it('removes items', async () => {
      const items = createSignal([
        { id: 1, name: 'Alice' },
        { id: 2, name: 'Bob' },
      ])

      const listBinding = createKeyedList(
        () => items(),
        item => item.id,
        (itemSig, indexSig) => {
          const div = document.createElement('div')
          createEffect(() => {
            div.textContent = `${itemSig().name}-${indexSig()}`
          })
          return [div]
        },
      )

      container.appendChild(listBinding.marker)
      listBinding.flush?.()

      await tick()

      expect(container.children.length).toBe(2)

      // Remove first item
      items([{ id: 2, name: 'Bob' }])

      await tick()

      expect(container.children.length).toBe(1)
      expect(container.children[0].textContent).toBe('Bob-0')
    })

    it('reorders items correctly', async () => {
      const items = createSignal([
        { id: 1, name: 'Alice' },
        { id: 2, name: 'Bob' },
        { id: 3, name: 'Charlie' },
      ])

      const listBinding = createKeyedList(
        () => items(),
        item => item.id,
        (itemSig, indexSig) => {
          const div = document.createElement('div')
          createEffect(() => {
            div.textContent = `${itemSig().name}-${indexSig()}`
          })
          return [div]
        },
      )

      container.appendChild(listBinding.marker)
      listBinding.flush?.()

      await tick()

      const firstChild = container.children[0]
      const secondChild = container.children[1]
      const thirdChild = container.children[2]

      // Reverse order
      items([
        { id: 3, name: 'Charlie' },
        { id: 2, name: 'Bob' },
        { id: 1, name: 'Alice' },
      ])

      await tick()

      // Same DOM nodes, reordered
      expect(container.children[0]).toBe(thirdChild)
      expect(container.children[1]).toBe(secondChild)
      expect(container.children[2]).toBe(firstChild)

      // Content and indices updated
      expect(container.children[0].textContent).toBe('Charlie-0')
      expect(container.children[1].textContent).toBe('Bob-1')
      expect(container.children[2].textContent).toBe('Alice-2')
    })

    it('preserves DOM nodes during reorder', async () => {
      const items = createSignal([
        { id: 1, name: 'Alice' },
        { id: 2, name: 'Bob' },
      ])

      const listBinding = createKeyedList(
        () => items(),
        item => item.id,
        (itemSig, indexSig) => {
          const div = document.createElement('div')
          createEffect(() => {
            div.textContent = `${itemSig().name}-${indexSig()}`
          })
          return [div]
        },
      )

      container.appendChild(listBinding.marker)
      listBinding.flush?.()

      await tick()

      const firstNode = container.children[0]
      const secondNode = container.children[1]

      // Swap order
      items([
        { id: 2, name: 'Bob' },
        { id: 1, name: 'Alice' },
      ])

      await tick()

      // Nodes are preserved, just moved
      expect(container.children[0]).toBe(secondNode)
      expect(container.children[1]).toBe(firstNode)
    })

    it('handles multiple nodes per item', async () => {
      const items = createSignal([
        { id: 1, name: 'Alice', desc: 'Engineer' },
        { id: 2, name: 'Bob', desc: 'Designer' },
      ])

      const listBinding = createKeyedList(
        () => items(),
        item => item.id,
        (itemSig, _indexSig) => {
          const dt = document.createElement('dt')
          const dd = document.createElement('dd')

          createEffect(() => {
            dt.textContent = itemSig().name
            dd.textContent = itemSig().desc
          })

          return [dt, dd]
        },
      )

      container.appendChild(listBinding.marker)
      listBinding.flush?.()

      await tick()

      expect(container.children.length).toBe(4) // 2 items * 2 nodes each
      expect(container.children[0].textContent).toBe('Alice')
      expect(container.children[1].textContent).toBe('Engineer')
      expect(container.children[2].textContent).toBe('Bob')
      expect(container.children[3].textContent).toBe('Designer')
    })

    it('cleans up on dispose', async () => {
      const items = createSignal([
        { id: 1, name: 'Alice' },
        { id: 2, name: 'Bob' },
      ])

      const _destroyCount = 0

      const listBinding = createKeyedList(
        () => items(),
        item => item.id,
        (itemSig, _indexSig) => {
          const div = document.createElement('div')
          createEffect(() => {
            div.textContent = itemSig().name
          })
          // Track cleanup
          return [div]
        },
      )

      container.appendChild(listBinding.marker)
      listBinding.flush?.()

      await tick()

      expect(container.children.length).toBe(2)

      // Dispose
      listBinding.dispose()

      expect(container.children.length).toBe(0)
    })

    it('defers keyed list diffing until markers are mounted', async () => {
      const calls: number[] = []
      const items = createSignal([1, 2, 3])

      const list = createKeyedList(
        () => {
          calls.push(1)
          return items()
        },
        item => item,
        itemSig => {
          const text = document.createTextNode('')
          createEffect(() => {
            text.textContent = String(itemSig())
          })
          return [text]
        },
      )

      expect(calls.length).toBe(0)

      container.appendChild(list.marker)
      list.flush?.()
      await tick()
      expect(calls.length).toBe(1)

      items([3, 4])
      await tick()
      expect(calls.length).toBe(2)

      list.dispose()
    })

    it('renders and updates keyed lists in detached containers', async () => {
      const calls: number[] = []
      const items = createSignal([1, 2, 3])
      const detached = document.createElement('div')

      const list = createKeyedList(
        () => {
          calls.push(1)
          return items()
        },
        item => item,
        itemSig => {
          const text = document.createTextNode('')
          createEffect(() => {
            text.textContent = String(itemSig())
          })
          return [text]
        },
      )

      detached.appendChild(list.marker)
      list.flush?.()
      expect(detached.textContent).toBe('123')
      await tick()
      expect(calls.length).toBe(1)

      items([3, 4])
      await tick()
      expect(detached.textContent).toBe('34')
      expect(calls.length).toBe(2)

      document.body.appendChild(detached)
      await tick()
      expect(calls.length).toBe(2)

      list.dispose()
      detached.remove()
    })

    it('starts deferred keyed list when markers connect in a non-global document', async () => {
      const foreignDoc = document.implementation.createHTMLDocument('foreign')
      const startMarker = foreignDoc.createComment('fict:list:start')
      const endMarker = foreignDoc.createComment('fict:list:end')
      const items = createSignal([1, 2])

      const list = createKeyedList(
        () => items(),
        item => item,
        itemSig => {
          const span = foreignDoc.createElement('span')
          createEffect(() => {
            span.textContent = String(itemSig())
          })
          return [span]
        },
        false,
        startMarker,
        endMarker,
      )

      list.flush?.()
      await tick()
      expect(foreignDoc.body.querySelectorAll('span').length).toBe(0)

      foreignDoc.body.append(startMarker, endMarker)
      await tick()
      expect(
        Array.from(foreignDoc.body.querySelectorAll('span')).map(node => node.textContent),
      ).toEqual(['1', '2'])

      items([2, 3])
      await tick()
      expect(
        Array.from(foreignDoc.body.querySelectorAll('span')).map(node => node.textContent),
      ).toEqual(['2', '3'])

      list.dispose()
    })

    it('runs keyed block onMount after DOM insertion', async () => {
      const mounts: boolean[] = []
      const items = createSignal([{ id: 1 }])

      const list = createKeyedList(
        () => items(),
        item => item.id,
        itemSig => {
          const div = document.createElement('div')
          onMount(() => {
            mounts.push(div.isConnected)
          })
          createEffect(() => {
            div.textContent = String(itemSig().id)
          })
          return [div]
        },
      )

      container.appendChild(list.marker)
      list.flush?.()
      await tick()

      expect(mounts).toEqual([true])

      list.dispose()
    })
  })
})
