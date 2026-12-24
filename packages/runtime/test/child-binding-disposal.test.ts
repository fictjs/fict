import { describe, expect, it } from 'vitest'

import { batch, createEffect, onCleanup, render } from '../src/index'
import { createSignal, reactive } from '../src/advanced'
import { createChildBinding } from '../src/binding'
import { assign } from '../src/compiled-props'
import { insert, insertBetween } from '../src/compiled-children'
import { createElement } from '../src/dom'
import { createKeyedList } from '../src/list-helpers'
import type { FictNode } from '../src/types'

describe('dynamic child binding disposal', () => {
  it.each([
    { mode: 'insert', phase: 'getter' },
    { mode: 'insert', phase: 'render' },
    { mode: 'children', phase: 'getter' },
    { mode: 'children', phase: 'render' },
    { mode: 'between', phase: 'getter' },
    { mode: 'between', phase: 'render' },
    { mode: 'assigned', phase: 'getter' },
    { mode: 'assigned', phase: 'render' },
  ])('releases the pending child when $mode destroys its host during $phase', ({ mode, phase }) => {
    const host = document.createElement('div')
    const source = createSignal(0)
    const version = createSignal(0)
    let runs = 0
    let cleanups = 0
    let stop = () => {}
    const Child = () => {
      createEffect(() => {
        source()
        runs++
      })
      onCleanup(() => {
        cleanups++
      })
      if (phase === 'render') stop()
      return { type: 'span', props: { children: 'child' } }
    }
    const value = (): FictNode => {
      if (version() === 0) return 'initial'
      if (phase === 'getter') stop()
      return { type: Child, props: {} }
    }
    stop = render(() => {
      const box = document.createElement('div')
      if (mode === 'insert') insert(box, value, createElement)
      else if (mode === 'children') createChildBinding(box, reactive(value), createElement)
      else if (mode === 'assigned') assign(box, { children: reactive(value) })
      else {
        const start = document.createComment('start')
        const end = document.createComment('end')
        box.append(start, end)
        insertBetween(start, end, value, createElement)
      }
      return box
    }, host)
    try {
      batch(() => version(1))
      expect(host.textContent).toBe('')
      expect(cleanups).toBe(runs)
      const before = runs
      batch(() => source(1))
      expect(runs).toBe(before)
    } finally {
      stop()
    }
  })
})

describe('what the expression of a text creates', () => {
  const modes = ['insert', 'children', 'between', 'assigned', 'list']

  function mount(mode: string, value: () => string): { host: Element; stop: () => void } {
    const host = document.createElement('div')
    const stop = render(() => {
      const box = document.createElement('div')
      if (mode === 'insert') insert(box, value, createElement)
      else if (mode === 'children') createChildBinding(box, reactive(value), createElement)
      else if (mode === 'assigned') assign(box, { children: reactive(value) })
      else if (mode === 'list') {
        const list = createKeyedList(
          () => [value()],
          (_, index) => index,
          text => {
            const row = document.createElement('p')
            insert(row, text)
            return [row]
          },
        )
        box.append(list.marker)
        list.flush?.()
        onCleanup(list.dispose)
      } else {
        const start = document.createComment('start')
        const end = document.createComment('end')
        box.append(start, end)
        insertBetween(start, end, value, createElement)
      }
      return box
    }, host)
    return { host, stop }
  }

  it.each(modes)('lives until the next value is ready in %s', mode => {
    const key = createSignal('a')
    const log: string[] = []
    let views = 0
    // The text follows the key only through the view, like the data of a request.
    const read = () => {
      const id = ++views
      const view = createSignal('')
      createEffect(() => {
        view(key())
      })
      log.push(`open ${id}`)
      onCleanup(() => {
        log.push(`close ${id}`)
      })
      return view()
    }
    const { host, stop } = mount(mode, read)
    try {
      expect(host.textContent).toBe('a')
      batch(() => key('b'))
      expect(host.textContent).toBe('b')
      batch(() => key(''))
      expect(host.textContent).toBe('')
      batch(() => key('d'))
      expect(host.textContent).toBe('d')
      const order = ['open 1', 'open 2', 'close 1', 'open 3', 'close 2', 'open 4', 'close 3']
      expect(log).toEqual(order)
      stop()
      expect(log).toEqual([...order, 'close 4'])
    } finally {
      stop()
    }
  })

  it.each(modes)('ends with a host that the expression disposes in %s', mode => {
    const version = createSignal(0)
    const source = createSignal(0)
    let runs = 0
    let cleanups = 0
    let stop = () => {}
    const mounted = mount(mode, () => {
      const current = version()
      createEffect(() => {
        source()
        runs++
        onCleanup(() => {
          cleanups++
        })
      })
      if (current) stop()
      return 'text'
    })
    stop = mounted.stop
    batch(() => version(1))
    expect(runs).toBe(2)
    expect(cleanups).toBe(2)
    batch(() => source(1))
    expect(runs).toBe(2)
  })
})
