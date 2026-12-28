import { describe, expect, it, vi } from 'vitest'

import { createSignal } from '../src/advanced'
import { batch, onDestroy, onMount } from '../src/index'
import { createKeyedList } from '../src/list-helpers'

describe('keyed lists with ordered numeric keys', () => {
  it('keeps duplicate occurrence order across a rejected patch, shrink and regrowth', () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    const host = document.createElement('div')
    const items = createSignal([1, 2, 1, 1, 2])
    const list = createKeyedList<number>(
      items,
      key => {
        if (key === 0) throw new Error('rejected')
        return key
      },
      () => document.createElement('i'),
    )
    try {
      host.append(list.marker)
      list.flush?.()
      const [first, second, third, fourth, fifth] = Array.from(host.children)
      expect(() => batch(() => items([1, 1, 2, 2, 1, 1, 0]))).toThrow('rejected')
      expect(list.__duplicateKeyIdentitySize?.()).toBe(2)
      batch(() => items([2, 2, 1, 1, 1]))
      const order = [second, fifth, first, third, fourth]
      order.forEach((node, index) => expect(host.children[index]).toBe(node))
      batch(() => items([1, 2, 1]))
      expect(list.__duplicateKeyIdentitySize?.()).toBe(1)
      batch(() => items([1, 1, 1, 2, 2]))
      expect(host.children[0]).toBe(first)
      expect(host.children[1]).toBe(third)
      expect(host.children[2]).not.toBe(fourth)
      expect(host.children[3]).toBe(second)
      expect(host.children[4]).not.toBe(fifth)
    } finally {
      list.dispose()
      warn.mockRestore()
    }
    expect(list.__duplicateKeyIdentitySize?.()).toBe(0)
  })

  it('reuses the committed rows after a failed first reorder without probing any key twice', () => {
    const host = document.createElement('div')
    const items = createSignal<Array<string | number>>([-2, 0, 5, Infinity])
    const reads: Array<string | number> = []
    const list = createKeyedList<string | number>(
      items,
      value => {
        reads.push(value)
        if (value === 'reject') throw new Error('rejected')
        return value
      },
      () => document.createElement('span'),
    )
    try {
      host.append(list.marker)
      list.flush?.()
      const [a, b, c, d] = Array.from(host.children)
      expect(reads.splice(0)).toEqual(items())
      batch(() => items([...items()]))
      expect(reads.splice(0)).toEqual(items())
      expect(() => batch(() => items([-2, 5, 'reject', 0]))).toThrow('rejected')
      expect(reads.splice(0)).toEqual([-2, 5, 'reject'])
      batch(() => items([Infinity, 5, 0, -2, '0']))
      expect(reads).toEqual(items())
      expect(host.children.length).toBe(5)
      ;[d, c, b, a].forEach((el, i) => expect(host.children[i]).toBe(el))
      expect(host.children[4]).not.toBe(b)
    } finally {
      list.dispose()
    }
  })

  it('indexes both skipped and newly created rows when ordered insertions become duplicates', () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    const host = document.createElement('div')
    const items = createSignal([-4, -0, 4, 10])
    const reads: number[] = []
    const list = createKeyedList<number>(
      items,
      key => {
        reads.push(key)
        return key
      },
      () => document.createElement('i'),
    )
    try {
      host.append(list.marker)
      list.flush?.()
      const [, zero, four, ten] = Array.from(host.children)
      const update = (next: number[]) => {
        reads.length = 0
        batch(() => items(next))
        expect(reads).toEqual(next)
      }
      update([-2, 0, 3, 4, 10, Infinity])
      expect(host.children[1]).toBe(zero)
      expect(host.children[3]).toBe(four)
      expect(host.children[4]).toBe(ten)
      const three = host.children[2]
      // First 6 is new. The second requires an occurrence token, and 3
      // from the old range is still reusable even after passing it.
      update([-0, 4, 6, 6, 3, 0, 10])
      const [, , six, secondSix, , secondZero] = Array.from(host.children)
      expect(six).not.toBe(secondSix)
      expect(secondZero).not.toBe(zero)
      expect(list.__duplicateKeyIdentitySize?.()).toBe(2)
      update([6, 3, 0, 6, 4, -0, 10])
      ;[six, three, zero, secondSix, four, secondZero, ten].forEach((node, i) =>
        expect(host.children[i]).toBe(node),
      )
      update([0, 3, 4, 6])
      expect(list.__duplicateKeyIdentitySize?.()).toBe(0)
      expect(host.children[3]).toBe(six)
    } finally {
      list.dispose()
      warn.mockRestore()
    }
  })

  it('recovers only surviving rows after a rejected ordered replacement', () => {
    const host = document.createElement('div')
    const items = createSignal([1, 3, 5])
    const released: number[] = []
    const list = createKeyedList<number>(
      items,
      key => key,
      read => {
        const id = read()
        onDestroy(() => {
          released.push(id)
        })
        const el = document.createElement('span')
        el.textContent = String(id)
        return el
      },
    )
    const insert = host.insertBefore.bind(host)
    try {
      host.append(list.marker)
      list.flush?.()
      const [one, three, five] = Array.from(host.children)
      let reject = true
      host.insertBefore = ((node: Node, anchor: Node | null) => {
        const result = insert(node, anchor)
        if (reject && node.textContent === '4') {
          reject = false
          throw new Error('rejected replacement')
        }
        return result
      }) as typeof host.insertBefore
      expect(() => batch(() => items([1, 4, 5]))).toThrow('rejected replacement')
      expect(released).toEqual([3, 4])
      expect(host.textContent).toBe('15')
      batch(() => items([1, 3, 4, 5]))
      expect(host.textContent).toBe('1345')
      expect(host.children[0]).toBe(one)
      expect(host.children[1]).not.toBe(three)
      expect(host.children[3]).toBe(five)
    } finally {
      host.insertBefore = insert as typeof host.insertBefore
      list.dispose()
    }
    expect(released).toEqual([3, 4, 1, 3, 4, 5])
  })

  it('indexes the entire prefix when duplicate keys appear during population', () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    const host = document.createElement('div')
    const items = createSignal([-4, -0, 7, 0, NaN, NaN])
    const list = createKeyedList<number>(
      items,
      key => key,
      () => document.createElement('i'),
    )
    try {
      host.append(list.marker)
      list.flush?.()
      const [a, b, c, d, e, f] = Array.from(host.children)
      expect(list.__duplicateKeyIdentitySize?.()).toBe(2)
      batch(() => items([NaN, 7, 0, -0, -4, NaN]))
      ;[e, c, b, d, a, f].forEach((el, i) => expect(host.children[i]).toBe(el))
      batch(() => items([]))
      expect(list.__duplicateKeyIdentitySize?.()).toBe(0)
    } finally {
      list.dispose()
      warn.mockRestore()
    }
  })

  it('releases even rows that rendered no nodes on a clear', () => {
    const host = document.createElement('div')
    const items = createSignal([1, 2, 3])
    const released: number[] = []
    const list = createKeyedList<number>(
      items,
      key => key,
      read => {
        const id = read()
        onDestroy(() => {
          released.push(id)
        })
        return document.createDocumentFragment()
      },
    )
    try {
      host.append(list.marker)
      list.flush?.()
      batch(() => items([]))
      expect(released).toEqual([1, 2, 3])
      batch(() => items([1, 2, 3]))
    } finally {
      list.dispose()
    }
    expect(released).toEqual([1, 2, 3, 1, 2, 3])
  })

  it('does not mount the remaining rows after the first mount disposes the list', () => {
    const host = document.createElement('div')
    const mounted: number[] = []
    const list = createKeyedList(
      () => [1, 2, 3],
      id => id,
      read => {
        const id = read()
        onMount(() => {
          mounted.push(id)
          if (id === 1) list.dispose()
        })
        return document.createElement('i')
      },
    )
    host.append(list.marker)
    list.flush?.()
    expect(mounted).toEqual([1])
    expect(host.children.length).toBe(0)
  })
})
