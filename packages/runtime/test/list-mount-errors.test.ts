import { describe, expect, it, vi } from 'vitest'

import { createSignal } from '../src/advanced'
import { batch, onCleanup, onDestroy, onMount, render } from '../src/index'
import { createKeyedList, __fictTemplateList, __fictSnapshotList } from '../src/list-helpers'

describe('keyed list mount errors', () => {
  it('mounts every committed row even when an earlier mount callback throws', () => {
    const host = document.createElement('div')
    document.body.append(host)
    const failure = new Error('mount failed')
    const mounted: number[] = []
    const list = createKeyedList(
      () => [1, 2, 3],
      id => id,
      item => {
        const id = item()
        onMount(() => {
          mounted.push(id)
          if (id === 1) throw failure
        })
        return document.createElement('span')
      },
    )
    host.append(list.marker)
    try {
      expect(() => list.flush?.()).toThrow(failure)
      expect(mounted).toEqual([1, 2, 3])
    } finally {
      list.dispose()
      host.remove()
    }
  })

  it.each(['general', 'template', 'snapshot'] as const)(
    'does not retry a failed %s mount after its render transaction has rolled back',
    async kind => {
      const host = document.createElement('section')
      const items = createSignal([1, 2])
      const created: number[] = []
      const released: number[] = []
      const cleanup = vi.fn()
      const owner = document.createElement('div')
      const start = document.createComment('start')
      const end = document.createComment('end')
      owner.append(start, end)
      const read = () => {
        onCleanup(cleanup)
        return items()
      }
      const key = (item: number) => item
      const row = (_: unknown, _index: unknown, id: string | number) => {
        created.push(Number(id))
        onDestroy(() => {
          released.push(Number(id))
        })
        if (id === 2 && created.length === 2) throw new Error('failed row')
        return document.createElement('b')
      }
      const Component = () => {
        const mount =
          kind === 'general'
            ? createKeyedList
            : kind === 'template'
              ? __fictTemplateList
              : __fictSnapshotList
        const list = mount(read, key, row, false, start, end, true, 'html')
        list.flush?.()
        onDestroy(list.dispose)
        return owner
      }
      expect(() => render(() => ({ type: Component, props: null }), host)).toThrow('failed row')
      await Promise.resolve()
      batch(() => items([3]))
      expect(created).toEqual([1, 2])
      expect(released).toEqual([2, 1])
      expect(cleanup).toHaveBeenCalledTimes(1)
      expect(owner.childNodes.length).toBe(0)
      expect(host.childNodes.length).toBe(0)
    },
  )

  it('leaves an explicit retry to the caller when the initial flush fails', async () => {
    const host = document.createElement('section')
    let attempts = 0
    const list = createKeyedList(
      () => [1],
      item => item,
      () => {
        if (!attempts++) throw new Error('retry later')
        return document.createElement('b')
      },
    )
    try {
      host.append(list.marker)
      expect(() => list.flush?.()).toThrow('retry later')
      await Promise.resolve()
      expect(attempts).toBe(1)
      list.flush?.()
      expect(attempts).toBe(2)
      expect(host.children.length).toBe(1)
    } finally {
      list.dispose()
    }
  })
})
