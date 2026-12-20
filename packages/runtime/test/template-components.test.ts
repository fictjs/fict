import { describe, expect, it, vi } from 'vitest'

import { createSignal } from '../src/advanced'
import { batch, onDestroy, onMount, untrack } from '../src/index'
import { __fictEnterHydration, __fictExitHydration, withHydration } from '../src/hydration'
import {
  __fictCreateTemplate,
  __fictDisableSSR,
  __fictEnableSSR,
  __fictRenderTemplate,
  __fictSnapshotList,
  __fictTemplateList,
  __fictUseContext,
  __fictUseSignal,
  bindProperty,
  template,
} from '../src/internal'
import { getCurrentRoot } from '../src/lifecycle'
import { createPropsProxy, unwrapProps } from '../src/props'
import { isNonReactiveFn } from '../src/function-markers'

describe('compiled component template ownership', () => {
  it('preserves the prop proxy identity and normalizes projected callbacks on demand', () => {
    const click = () => 'called'
    const input = { id: 'save', click }
    const type = (props: Record<string, unknown>) => {
      // Matchers can inspect proxy properties when rendering object values.
      const before = isNonReactiveFn(click)
      const handler = props.click
      const after = isNonReactiveFn(click)
      expect(before).toBe(false)
      expect(handler).toBe(click)
      expect(after).toBe(true)
      expect(props).not.toBe(input)
      expect(unwrapProps(props)).toBe(input)
      expect(createPropsProxy(input)).toBe(props)
      expect(createPropsProxy(props)).toBe(props)
      expect(props.id).toBe('save')
      return document.createElement('button')
    }
    expect(__fictCreateTemplate({ type, props: input }).nodeName).toBe('BUTTON')
  })

  it('keeps the hook context, mount order and disposal of a template root', () => {
    const host = document.createElement('div')
    const make = template('<span></span>')
    const events: string[] = []
    let update!: (value: string) => void
    const type = () => {
      const value = __fictUseSignal(__fictUseContext(), 'ready')
      update = value
      const el = make() as Element
      bindProperty(el, 'textContent', value, true)
      onMount(() => {
        events.push(host.textContent!)
      })
      onDestroy(() => {
        events.push('destroy')
      })
      return el
    }
    const stop = __fictRenderTemplate(() => ({ type, props: null }), host)
    const first = host.firstChild!
    expect(events).toEqual(['ready'])
    batch(() => update('next'))
    expect(first.textContent).toBe('next')
    stop()
    stop()
    batch(() => update('late'))
    expect(first.textContent).toBe('next')
    expect(host.firstChild).toBeNull()
    expect(events).toEqual(['ready', 'destroy'])
    expect(getCurrentRoot()).toBeUndefined()
  })

  it('rolls back setup failures without clearing the previous view', () => {
    const host = document.createElement('div')
    host.textContent = 'previous'
    const cleanup = vi.fn()
    const error = new Error('setup')
    const type = () => {
      onDestroy(cleanup)
      throw error
    }
    expect(() => __fictRenderTemplate(() => ({ type, props: null }), host)).toThrow(error)
    expect(cleanup).toHaveBeenCalledTimes(1)
    expect(host.textContent).toBe('previous')
    expect(getCurrentRoot()).toBeUndefined()
  })

  it('preserves eager SSR boundaries and claims the original DOM on hydration', () => {
    const host = document.createElement('div')
    const make = template('<span>server</span>')
    const type = () => make()
    __fictEnableSSR(false)
    try {
      host.appendChild(__fictCreateTemplate({ type, props: null }))
      expect(host.innerHTML).toBe(
        '<!--fict:component-start--><span>server</span><!--fict:component-end-->',
      )
    } finally {
      __fictDisableSSR()
    }
    const first = host.firstElementChild
    __fictEnterHydration()
    let stop: () => void
    try {
      stop = __fictRenderTemplate(() => ({ type, props: null }), host)
      expect(host.firstElementChild).toBe(first)
      expect(host.children.length).toBe(1)
    } finally {
      __fictExitHydration()
    }
    stop()
    expect(host.childNodes).toHaveLength(0)
  })
})

describe('compiled template lists', () => {
  type Row = { id: number; label: string }

  it.each([false, true])(
    'keeps every fragment child through a template swap and removal (hydrate = %s)',
    hydrate => {
      const doc = document.implementation.createHTMLDocument()
      const host = doc.createElement('section')
      doc.body.append(host)
      const markup = '<b></b><i></i>'
      host.innerHTML = '<!--start-->' + (hydrate ? markup.repeat(3) : '') + '<!--end-->'
      const server = [...host.children]
      const start = host.firstChild as Comment
      const end = host.lastChild as Comment
      const rows = createSignal([1, 2, 3])
      const render = template(markup)
      if (hydrate) __fictEnterHydration()
      const list = __fictTemplateList<number>(
        rows,
        x => x,
        () => render(),
        false,
        start,
        end,
        true,
        'html',
        false,
        true,
      )
      try {
        if (hydrate) {
          withHydration(
            doc.body,
            () => {
              expect(template('<section><!----><!----></section>')()).toBe(host)
              list.flush?.()
            },
            { strictHydration: true },
          )
        } else list.flush?.()
      } finally {
        if (hydrate) __fictExitHydration()
      }
      try {
        const nodes = [...host.children]
        expect(nodes).toHaveLength(6)
        nodes.forEach((node, i) => {
          expect(node.ownerDocument).toBe(doc)
          if (hydrate) expect(node).toBe(server[i])
        })
        batch(() => rows([3, 2, 1]))
        ;[4, 5, 2, 3, 0, 1].forEach((index, position) =>
          expect(host.children[position]).toBe(nodes[index]),
        )
        batch(() => rows([2]))
        expect(host.children).toHaveLength(2)
        expect(host.firstElementChild).toBe(nodes[2])
        expect(host.lastElementChild).toBe(nodes[3])
        batch(() => rows([]))
        expect(start.nextSibling).toBe(end)
      } finally {
        list.dispose()
      }
    },
  )

  it.each([false, true])(
    'restores live indices after a rejected template row (snapshot = %s)',
    snapshot => {
      const parent = document.createElement('section')
      const start = document.createComment('start')
      const end = document.createComment('end')
      parent.append(start, end)
      const rows = createSignal([
        { id: 1, label: 'A' },
        { id: 2, label: 'B' },
      ])
      const list = __fictTemplateList<Row>(
        rows,
        row => row.id,
        (item, index, key) => {
          if (key === 3) throw new Error('rejected')
          const value = untrack<Row>(item)
          const el = document.createElement('b')
          bindProperty(el, 'textContent', () => (snapshot ? value : item()).label + index(), true)
          return el
        },
        true,
        start,
        end,
        true,
        'html',
        false,
        snapshot,
      )
      try {
        list.flush?.()
        const a = parent.firstElementChild
        const replacement = [
          { id: 2, label: 'X' },
          { id: 1, label: 'Y' },
        ]
        expect(() => batch(() => rows([...replacement, { id: 3, label: 'Z' }]))).toThrow('rejected')
        expect(parent.firstElementChild).toBe(a)
        expect(parent.textContent).toBe('A0B1')
        batch(() => rows(replacement))
        expect(parent.lastElementChild).toBe(a)
        expect(parent.textContent).toBe(snapshot ? 'B0A1' : 'X0Y1')
      } finally {
        list.dispose()
      }
    },
  )

  it('passes callable snapshot values through untouched and only recreates removed keys', () => {
    const host = document.createElement('section')
    const start = document.createComment('start')
    const end = document.createComment('end')
    host.append(start, end)
    const a = Object.assign(vi.fn(), { id: 1, label: createSignal('A') })
    const b = Object.assign(vi.fn(), { id: 2, label: createSignal('B') })
    const c = Object.assign(vi.fn(), { id: 1, label: createSignal('C') })
    const rows = createSignal([a, b])
    const created: [typeof a, number, string | number][] = []
    const disposed: number[] = []
    const list = __fictSnapshotList<typeof a>(
      rows,
      item => item.id,
      (item, index, key) => {
        created.push([item, index, key])
        onDestroy(() => {
          disposed.push(item.id)
        })
        const node = document.createElement('span')
        bindProperty(node, 'textContent', () => item.label(), true)
        return node
      },
      false,
      start,
      end,
      true,
      'html',
    )
    try {
      list.flush?.()
      const first = host.firstElementChild
      expect(host.textContent).toBe('AB')
      batch(() => rows([b, c]))
      expect(host.children[1]).toBe(first)
      expect(host.textContent).toBe('BA')
      batch(() => a.label('A2'))
      expect(host.textContent).toBe('BA2')
      batch(() => rows([b]))
      expect(disposed).toEqual([1])
      batch(() => rows([b, c]))
      expect(host.textContent).toBe('BC')
      expect(host.children[1]).not.toBe(first)
      expect(created).toEqual([
        [a, 0, 1],
        [b, 1, 2],
        [c, 1, 1],
      ])
      for (const item of [a, b, c]) expect(item).not.toHaveBeenCalled()
    } finally {
      list.dispose()
    }
    expect(disposed.sort()).toEqual([1, 1, 2])
  })

  it.each([false, true])(
    'retains the original snapshot across replacement and moves (live index = %s)',
    live => {
      const host = document.createElement('section')
      const start = document.createComment('start')
      const end = document.createComment('end')
      host.append(start, end)
      const rows = createSignal([
        { id: 1, label: 'A' },
        { id: 2, label: 'B' },
      ])
      const created: number[] = []
      const list = __fictTemplateList<Row>(
        rows,
        row => row.id,
        (read, index) => {
          const item = untrack<Row>(read)
          created.push(item.id)
          const node = document.createElement('span')
          bindProperty(node, 'textContent', () => item.label + index(), true)
          return node
        },
        live,
        start,
        end,
        true,
        'html',
        false,
        true,
      )
      try {
        list.flush?.()
        const a = host.firstElementChild
        expect(host.textContent).toBe('A0B1')
        batch(() =>
          rows([
            { id: 1, label: 'replacement' },
            { id: 2, label: 'replacement' },
          ]),
        )
        expect(host.textContent).toBe('A0B1')
        batch(() =>
          rows([
            { id: 2, label: 'C' },
            { id: 1, label: 'D' },
            { id: 3, label: 'E' },
          ]),
        )
        expect(host.children[1]).toBe(a)
        expect(host.textContent).toBe(live ? 'B0A1E2' : 'B1A0E2')
        batch(() => rows([]))
        batch(() => rows([{ id: 1, label: 'F' }]))
        expect(host.textContent).toBe('F0')
        expect(host.firstElementChild).not.toBe(a)
        expect(created).toEqual([1, 2, 3, 1])
      } finally {
        list.dispose()
      }
      expect(host.childNodes).toHaveLength(0)
    },
  )

  it.each([true, false])(
    'keeps row ownership and identity across moves (hydrate = %s)',
    hydrate => {
      const doc = document.implementation.createHTMLDocument()
      const host = doc.createElement('section')
      host.innerHTML = hydrate ? '<!--start--><b>A</b><b>B</b><!--end-->' : '<!--start--><!--end-->'
      const server = host.firstElementChild
      const start = host.firstChild as Comment
      const end = host.lastChild as Comment
      const rows = createSignal([
        { id: 1, value: 'A' },
        { id: 2, value: 'B' },
      ])
      const detached: number[] = []
      const make = template('<b></b>')
      if (hydrate) __fictEnterHydration()
      const list = __fictTemplateList<{ id: number; value: string }>(
        rows,
        row => row.id,
        (read, _, key) => {
          const node = make() as Element
          bindProperty(node, 'textContent', () => read().value, true)
          onDestroy(() => {
            detached.push(Number(key))
          })
          return node
        },
        false,
        start,
        end,
        true,
        'html',
      )
      try {
        if (hydrate) {
          doc.body.appendChild(host)
          withHydration(
            doc.body,
            () => {
              expect(template('<section><!----><!----></section>')()).toBe(host)
              list.flush?.()
            },
            { strictHydration: true },
          )
        } else list.flush?.()
      } finally {
        if (hydrate) __fictExitHydration()
      }
      try {
        const a = host.firstElementChild!
        expect(host.textContent).toBe('AB')
        expect(a.ownerDocument).toBe(doc)
        if (hydrate) expect(a).toBe(server)
        batch(() =>
          rows([
            { id: 2, value: 'C' },
            { id: 1, value: 'D' },
          ]),
        )
        expect(host.lastElementChild).toBe(a)
        expect(host.textContent).toBe('CD')
        batch(() => rows([{ id: 1, value: 'E' }]))
        expect(detached).toEqual([2])
        expect(host.firstElementChild).toBe(a)
        expect(a.textContent).toBe('E')
      } finally {
        list.dispose()
      }
      expect(detached).toEqual([2, 1])
      expect(host.childNodes).toHaveLength(0)
    },
  )
})
