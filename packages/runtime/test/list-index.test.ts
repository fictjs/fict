import { describe, expect, it, vi } from 'vitest'

import { createSignal } from '../src/advanced'
import { batch, onDestroy, onMount } from '../src/index'
import { createKeyedList } from '../src/list-helpers'

describe('keyed lists with ordered numeric keys', () => {
  it('reuses the committed rows after a failed first reorder without probing any key twice', () => {
    const host = document.createElement('div')
    const items = createSignal<Array<string | number>>([-2, 0, 5, Infinity])
    const reads: Array<string | number> = []
    const list = createKeyedList(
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

  it('indexes the entire prefix when duplicate keys appear during population', () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    const host = document.createElement('div')
    const items = createSignal([-4, -0, 7, 0, NaN, NaN])
    const list = createKeyedList(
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
    const list = createKeyedList(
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
