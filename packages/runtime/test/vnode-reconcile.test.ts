import { describe, expect, it, vi } from 'vitest'

import { createSignal, reactive } from '../src/advanced'
import { bindVNodeProps, createChildBinding } from '../src/binding'
import { spread } from '../src/compiled-props'
import { insert } from '../src/compiled-children'
import { createElement } from '../src/dom'
import { hydrateComponent } from '../src/hydrate'
import { batch, createRoot, createEffect, onCleanup, onMount, render } from '../src/index'
import { registerSelectValueSetter } from '../src/select-value'
import type { FictNode, FictVNode } from '../src/types'

import { dynamic } from './compiled-child'

describe('VNode reconciliation', () => {
  it.each(
    ['child', 'insert'].flatMap(mode =>
      ['move', 'detach', 'cleanup'].map(phase => ({ mode, phase })),
    ),
  )('owns split VNode ranges during $mode disposal on $phase', ({ mode, phase }) => {
    const host = document.body.appendChild(document.createElement('div'))
    const parent = document.createElement('div')
    const before = document.createTextNode('before')
    const after = document.createTextNode('after')
    const ids = createSignal([1, 2, 3, 4])
    const stopped: number[] = []
    const mounted: number[] = []
    function Field({ id }: { id: number }) {
      onMount(() => {
        mounted.push(id)
      })
      onCleanup(() => {
        stopped.push(id)
        if (phase === 'cleanup' && id === 2) stop()
      })
      return document.createElement('input')
    }
    const view = () => ids().map(id => ({ type: Field, key: id, props: { id } }))
    const stop = render(() => {
      parent.append(before)
      if (mode === 'child') createChildBinding(parent, view, createElement)
      else insert(parent, view, createElement)
      parent.append(after)
      return parent
    }, host)
    try {
      Object.defineProperty(parent, 'moveBefore', { value: undefined })
      const move = parent.insertBefore.bind(parent)
      const detach = parent.removeChild.bind(parent)
      let count = 0
      let connected = true
      if (phase === 'detach')
        parent.removeChild = node => {
          const result = detach(node)
          if (connected) {
            connected = false
            stop()
          }
          return result
        }
      parent.insertBefore = (node, anchor) => {
        count++
        const result = move(node, anchor)
        if (phase === 'move') stop()
        return result
      }
      batch(() => ids(phase === 'move' ? [4, 5, 3, 1, 2] : [4, 5]))
      expect(count).toBe(phase === 'move' ? 1 : 0)
      expect(host.childNodes).toHaveLength(0)
      expect(parent.childNodes).toHaveLength(2)
      expect(parent.firstChild).toBe(before)
      expect(parent.lastChild).toBe(after)
      expect(mounted).toEqual([1, 2, 3, 4])
      expect(stopped.sort()).toEqual([1, 2, 3, 4, 5])
    } finally {
      stop()
      host.remove()
    }
  })

  it('retains the child writer across mixed VNode and spread layer disposal', () => {
    const host = document.createElement('div')
    const title = createSignal('before')
    const base = createRoot(() => bindVNodeProps(host, () => ({ title: title() }), false))
    const value = createSignal('first')
    const overlay = createRoot(() => spread(host, () => ({ children: value() })))
    const attrs = createRoot(() => spread(host, { children: 'ignored', id: 'attr' }, false, true))
    try {
      expect(host.textContent).toBe('first')
      batch(() => value('second'))
      batch(() => title('after'))
      expect(host.textContent).toBe('second')
      expect(host.title).toBe('after')
      overlay.dispose()
      expect(host.textContent).toBe('')
      expect(host.id).toBe('attr')
      batch(() => value('released'))
      expect(host.textContent).toBe('')
      const last = createRoot(() => spread(host, { children: 'last' }))
      try {
        expect(host.textContent).toBe('last')
      } finally {
        last.dispose()
      }
      expect(host.textContent).toBe('')
    } finally {
      attrs.dispose()
      overlay.dispose()
      base.dispose()
    }
  })

  it('synchronizes stable option ranges and recovers a range moved to another parent', () => {
    const select = document.createElement('select')
    const version = createSignal(0)
    const option = new Option('only', '1')
    const Row = () => option
    const binding = createChildBinding(
      select,
      () => ({ type: Row, props: { version: version() } }),
      createElement,
    )
    const selections: string[] = []
    registerSelectValueSetter(select, () => {
      select.value = '1'
      selections.push(select.value)
    })
    try {
      select.selectedIndex = -1
      batch(() => version(1))
      expect(selections).toEqual(['1'])
      const detached = document.createDocumentFragment()
      while (select.firstChild !== binding.marker) detached.append(select.firstChild!)
      expect(select.options).toHaveLength(0)
      batch(() => version(2))
      expect(select.options[0]).toBe(option)
      expect(selections).toEqual(['1', '1'])
    } finally {
      binding.dispose?.()
    }
  })

  it('leaves nodes adopted during teardown with their new parent', () => {
    const destination = document.createElement('div')
    const host = document.createElement('div')
    const show = createSignal(true)
    const input = document.createElement('input')
    function Row() {
      onCleanup(() => {
        destination.append(input)
      })
      return input
    }
    const stop = render(() => dynamic(() => [show() && { type: Row, props: {} }, 'after']), host)
    try {
      expect(host.contains(input)).toBe(true)
      batch(() => show(false))
      expect(destination.firstChild).toBe(input)
      expect(host.textContent).toBe('after')
    } finally {
      stop()
    }
  })

  it('does not remove a replaced child adopted elsewhere when its old range detaches', () => {
    const host = document.createElement('div')
    const destination = document.createElement('div')
    const swapped = createSignal(false)
    const Row = () => dynamic(() => ({ type: swapped() ? 'b' : 'i', props: {} }))
    const stop = render(() => dynamic(() => ({ type: Row, props: {} })), host)
    const first = host.querySelector('i')!
    batch(() => swapped(true))
    expect(host.querySelector('b')).toBeTruthy()
    destination.append(first)
    host.replaceChildren()
    stop()
    expect(destination.firstChild).toBe(first)
  })

  it.each(['value', 'prop:value'])('clears nullish %s on retained form controls', key => {
    const form = document.createElement('form')
    const value = createSignal<string | null | undefined>('yes')
    const options = ['', 'yes', 'null', 'undefined'].map(text => ({
      type: 'option',
      props: { value: text, children: text || 'empty' },
    }))
    const stop = render(
      () =>
        dynamic(() =>
          ['input', 'textarea', 'select'].map(type => ({
            type,
            key: type,
            props: {
              name: type,
              [key]: value(),
              ...(type === 'select' ? { children: options } : {}),
            },
          })),
        ),
      form,
    )
    const inputs = Array.from(form.querySelectorAll('input,textarea,select'))
    try {
      for (const next of ['yes', undefined, 'yes', null, 'yes']) {
        batch(() => value(next))
        const data = new FormData(form)
        expect(inputs).toHaveLength(3)
        for (const input of inputs) {
          expect(form.querySelector(input.localName)).toBe(input)
          expect(data.get(input.localName)).toBe(next ?? '')
        }
      }
    } finally {
      stop()
    }
  })

  it('keeps a server-rendered empty value empty during strict VNode hydration', () => {
    const host = document.createElement('div')
    host.innerHTML =
      '<!--fict:child-start--><!--fict:vnode-start--><input value=""><!--fict:vnode-end--><!--fict:child-->'
    const input = host.querySelector('input')!
    const stop = hydrateComponent(
      () => dynamic(() => ({ type: 'input', props: { value: undefined } })),
      host,
      { strictHydration: true },
    )
    try {
      expect(host.querySelector('input')).toBe(input)
      expect(input.value).toBe('')
    } finally {
      stop()
    }
  })

  it.each(['style', 'prop:style'])(
    'diffs the last applied %s even when a live VNode reuses a mutable object',
    key => {
      const host = document.createElement('div')
      const version = createSignal(0)
      const style: Record<string, string> = { color: 'red', '--accent': 'red' }
      let reads = 0
      Object.defineProperty(style, 'backgroundColor', {
        enumerable: true,
        get() {
          reads++
          return 'blue'
        },
      })
      const stop = render(
        () =>
          dynamic(() => ({
            type: 'span',
            props: { [key]: version() === 2 ? 'display: block' : style },
          })),
        host,
      )
      try {
        const el = host.querySelector('span')!
        el.style.borderWidth = '2px'
        expect(reads).toBe(1)
        delete style.color
        delete style['--accent']
        batch(() => version(1))
        expect(host.firstElementChild).toBe(el)
        expect(el.style.color).toBe('')
        expect(el.style.getPropertyValue('--accent')).toBe('')
        expect(el.style.backgroundColor).toBe('blue')
        expect(el.style.borderWidth).toBe('2px')
        expect(reads).toBe(2)
        batch(() => version(2))
        expect(el.style.display).toBe('block')
        batch(() => version(3))
        expect(el.style.display).toBe('')
        expect(el.style.backgroundColor).toBe('blue')
      } finally {
        stop()
      }
    },
  )

  it('applies custom properties and numeric styles from prop:style on initial creation', () => {
    const el = createElement({
      type: 'span',
      props: { 'prop:style': { '--accent': 'red', marginTop: 2 } },
    }) as HTMLElement
    expect(el.style.getPropertyValue('--accent')).toBe('red')
    expect(el.style.marginTop).toBe('2px')
  })

  it('uses customized built-in setters and preserves native presence for inherited properties', () => {
    class ManualAnchor extends HTMLAnchorElement {
      override set href(value: string) {
        super.href = '/manual/' + value
      }
      override get href() {
        return super.href
      }
    }
    customElements.define('manual-route-anchor', ManualAnchor, { extends: 'a' })
    customElements.define('inherited-route-anchor', class extends HTMLAnchorElement {}, {
      extends: 'a',
    })
    const manual = document.createElement('a', { is: 'manual-route-anchor' })
    const owner = createRoot(() => spread(manual, { href: 'api' }))
    expect(manual.getAttribute('href')).toBe('/manual/api')
    owner.dispose()
    for (const live of [false, true]) {
      const host = document.createElement('div')
      const href = createSignal<string | undefined>('intro')
      const make = (): FictNode => [
        { type: 'a', props: { is: 'manual-route-anchor', href: href() } },
        { type: 'a', props: { is: 'inherited-route-anchor', href: href() } },
      ]
      const stop = render(() => (live ? dynamic(make) : make()), host)
      const [manual, inherited] = host.querySelectorAll('a')
      expect(manual!.getAttribute('href')).toBe('/manual/intro')
      expect(inherited!.getAttribute('href')).toBe('intro')
      if (live) {
        batch(() => href('advanced'))
        expect(manual!.getAttribute('href')).toBe('/manual/advanced')
        batch(() => href(undefined))
        expect(inherited!.hasAttribute('href')).toBe(false)
      }
      stop()
    }
  })

  it('restores the latest VNode props and event owner after an independent spread is disposed', () => {
    const host = document.createElement('div')
    const title = createSignal('first')
    let clicks = 0
    const handler = () => clicks++
    const stop = render(
      () =>
        dynamic(() => ({
          type: 'button',
          props: { title: title(), disabled: false, onClickOnce: handler },
        })),
      host,
    )
    const button = host.querySelector('button')!
    const overlay = createRoot(() => spread(button, { title: 'busy', disabled: true }))
    batch(() => title('second'))
    expect(button.title).toBe('busy')
    expect(button.disabled).toBe(true)
    button.click()
    expect(clicks).toBe(0)
    overlay.dispose()
    expect(button.title).toBe('second')
    expect(button.disabled).toBe(false)
    button.click()
    const nextOverlay = createRoot(() => spread(button, { title: 'working' }))
    nextOverlay.dispose()
    button.click()
    expect(clicks).toBe(1)
    const replacement = createRoot(() => spread(button, { onClickOnce: () => (clicks += 10) }))
    button.click()
    expect(clicks).toBe(11)
    replacement.dispose()
    button.click()
    expect(clicks).toBe(11)
    stop()
    button.click()
    expect(clicks).toBe(11)
  })

  it('keeps independent refs and clears a shared ref only after its last owner releases it', () => {
    const host = document.createElement('div')
    const title = createSignal('first')
    const base = { current: null as Element | null }
    const upper = { current: null as Element | null }
    const stop = render(
      () => dynamic(() => ({ type: 'button', props: { ref: base, title: title() } })),
      host,
    )
    const button = host.querySelector('button')!
    const independent = createRoot(() => spread(button, { ref: upper }))
    const shared = createRoot(() => spread(button, { ref: base }))
    batch(() => title('updated'))
    expect(base.current).toBe(button)
    expect(upper.current).toBe(button)
    shared.dispose()
    expect(base.current).toBe(button)
    stop()
    expect(base.current).toBe(null)
    expect(upper.current).toBe(button)
    independent.dispose()
    expect(upper.current).toBe(null)
  })

  it.each([
    'textContent',
    'innerHTML',
    'dangerouslySetInnerHTML',
    'prop:textContent',
    'prop:innerHTML',
  ])('restores a live child range after %s replaces its contents', property => {
    const host = document.createElement('div')
    const version = createSignal(0)
    const text = createSignal('C')
    const removed: number[] = []
    function Child() {
      const id = version()
      onCleanup(() => removed.push(id))
      return { type: 'b', props: { children: dynamic(text) } }
    }
    const snapshots = [
      { children: 'A' },
      { [property]: property === 'dangerouslySetInnerHTML' ? { __html: 'B' } : 'B' },
      { children: { type: Child, props: {} } },
      { children: { type: Child, props: {} } },
      { [property]: property === 'dangerouslySetInnerHTML' ? { __html: 'D' } : 'D' },
      { children: 'E' },
    ]
    const stop = render(
      () => dynamic(() => ({ type: 'div', key: 1, props: snapshots[version()]! })),
      host,
    )
    const element = host.firstElementChild!
    try {
      for (const [index, expected] of ['A', 'B', 'C', 'C', 'D', 'E'].entries()) {
        batch(() => version(index))
        expect(host.firstElementChild).toBe(element)
        expect(element.textContent).toBe(expected)
        if (index === 3) {
          expect(removed).toEqual([])
          batch(() => text('updated'))
          expect(element.textContent).toBe('updated')
        }
      }
      expect(removed).toEqual([2])
    } finally {
      stop()
    }
  })

  it.each(['value', 'defaultValue', 'prop:value', 'prop:defaultValue'])(
    'restores textarea submission after releasing %s',
    key => {
      const form = document.createElement('form')
      const phase = createSignal(0)
      const label = createSignal('child')
      const stop = render(
        () =>
          dynamic(() => ({
            type: 'textarea',
            props: {
              name: 'note',
              ...(phase() % 2 ? { children: dynamic(label) } : { [key]: 'property' }),
            },
          })),
        form,
      )
      const field = form.querySelector('textarea')!
      const check = (value: string) => {
        expect(form.querySelector('textarea')).toBe(field)
        expect(field.value).toBe(value)
        expect(new FormData(form).get('note')).toBe(value)
      }
      try {
        check('property')
        batch(() => phase(1))
        check('child')
        batch(() => label('updated'))
        check('updated')
        batch(() => phase(2))
        check('property')
        batch(() => phase(3))
        check('updated')
        field.value = 'user edit'
        batch(() => label('new default'))
        check('user edit')
        expect(field.defaultValue).toBe('new default')
        form.reset()
        check('new default')
      } finally {
        stop()
      }
    },
  )

  it('keeps textarea control when switching between value and prop:value', () => {
    const form = document.createElement('form')
    const phase = createSignal(0)
    const frames = [{ value: 'A' }, { 'prop:value': 'B' }, { value: 'C' }, { children: 'D' }]
    const stop = render(
      () =>
        dynamic(() => ({
          type: 'textarea',
          props: { name: 'note', ...frames[phase()] },
        })),
      form,
    )
    const field = form.firstElementChild
    try {
      for (const [index, expected] of ['A', 'B', 'C', 'D'].entries()) {
        batch(() => phase(index))
        expect(form.firstElementChild).toBe(field)
        expect(new FormData(form).get('note')).toBe(expected)
      }
    } finally {
      stop()
    }
  })

  it.each(['defaultValue', 'prop:defaultValue'])(
    'keeps following %s and children across a controlled release until edited',
    key => {
      const form = document.createElement('form')
      const phase = createSignal(0)
      const frames = [
        { value: 'A' },
        { 'prop:value': 'B' },
        { [key]: 'C' },
        { children: 'D' },
        { [key]: 'E' },
        { [key]: 'F' },
        { children: 'G' },
        { [key]: 'H' },
      ]
      const stop = render(
        () =>
          dynamic(() => ({
            type: 'textarea',
            props: { name: 'note', ...frames[phase()] },
          })),
        form,
      )
      const field = form.querySelector('textarea')!
      try {
        for (const [index, expected] of Array.from('ABCDEFGH').entries()) {
          if (index === 6) field.value = 'user edit'
          batch(() => phase(index))
          expect(form.firstElementChild).toBe(field)
          expect(new FormData(form).get('note')).toBe(index < 6 ? expected : 'user edit')
          if (index >= 2) expect(field.defaultValue).toBe(expected)
        }
        form.reset()
        expect(new FormData(form).get('note')).toBe('H')
      } finally {
        stop()
      }
    },
  )

  it('never follows text children while a textarea is still controlled', () => {
    const form = document.createElement('form')
    const label = createSignal('initial')
    const controlled = createSignal('')
    const stop = render(
      () =>
        dynamic(() => ({
          type: 'textarea',
          props: { name: 'note', value: controlled(), children: dynamic(label) },
        })),
      form,
    )
    try {
      expect(new FormData(form).get('note')).toBe('')
      batch(() => controlled('initial'))
      batch(() => label('later'))
      expect(new FormData(form).get('note')).toBe('initial')
      expect(form.querySelector('textarea')!.defaultValue).toBe('later')
    } finally {
      stop()
    }
  })

  it('preserves a user edit even if a later default happens to match it', () => {
    const form = document.createElement('form')
    const label = createSignal('first')
    const released = createSignal(false)
    const stop = render(
      () =>
        dynamic(() => ({
          type: 'textarea',
          props: released() ? { children: dynamic(label) } : { value: 'controlled' },
        })),
      form,
    )
    try {
      batch(() => released(true))
      const field = form.querySelector('textarea')!
      field.value = 'typed'
      batch(() => label('typed'))
      batch(() => label('next'))
      expect(field.defaultValue).toBe('next')
      expect(field.value).toBe('typed')
      form.reset()
      expect(field.value).toBe('next')
    } finally {
      stop()
    }
  })

  it('uses the latest textarea default when a controlled value is removed', () => {
    const form = document.createElement('form')
    const controlled = createSignal(true)
    const stop = render(
      () =>
        dynamic(() => ({
          type: 'textarea',
          props: controlled()
            ? { name: 'note', value: 'current', defaultValue: 'old' }
            : { name: 'note', defaultValue: 'new' },
        })),
      form,
    )
    try {
      expect(new FormData(form).get('note')).toBe('current')
      batch(() => controlled(false))
      expect(new FormData(form).get('note')).toBe('new')
    } finally {
      stop()
    }
  })

  it.each(['div', 'textarea'])(
    'switches a live <%s> between property content and children',
    tag => {
      const host = document.createElement('div')
      const version = createSignal(0)
      const property = tag === 'textarea' ? 'value' : 'textContent'
      const snapshots = [
        { [property]: 'A' },
        { children: 'B' },
        { [property]: 'C' },
        { children: 'D' },
      ]
      const stop = render(
        () => dynamic(() => ({ type: tag, key: 'row', props: snapshots[version()]! })),
        host,
      )
      const element = host.firstElementChild!
      try {
        for (const [index, expected] of ['A', 'B', 'C', 'D'].entries()) {
          batch(() => version(index))
          expect(host.firstElementChild).toBe(element)
          const readValue = tag === 'textarea' && index % 2 === 0
          expect(readValue ? (element as HTMLTextAreaElement).value : element.textContent).toBe(
            expected,
          )
        }
      } finally {
        stop()
      }
    },
  )

  it('retains event ownership when a live VNode updates its props', () => {
    const host = document.createElement('div')
    const version = createSignal(0)
    let first = 0
    let replacement = 0
    const initialHandler = () => first++
    const nextHandler = () => replacement++
    const stop = render(
      () =>
        dynamic(() => ({
          type: 'button',
          props: {
            onClickOnce: version() < 2 ? initialHandler : nextHandler,
            onFocus: version() === 2 ? nextHandler : undefined,
            title: String(version()),
          },
        })),
      host,
    )
    const button = host.querySelector('button')!
    button.click()
    batch(() => version(1))
    button.click()
    expect(first).toBe(1)
    batch(() => version(2))
    expect(host.firstElementChild).toBe(button)
    button.dispatchEvent(new Event('focus'))
    expect(replacement).toBe(1)
    stop()
    button.click()
    button.dispatchEvent(new Event('focus'))
    expect(replacement).toBe(1)
  })

  it('retains reflected and prefixed attributes on detached labels through spread disposal', () => {
    const host = document.createElement('div')
    const stop = render(
      () =>
        dynamic(() => ({
          type: 'label',
          props: { htmlFor: 'email', className: 'field', 'bool:hidden': true },
        })),
      host,
    )
    const label = host.querySelector('label')!
    const overlay = createRoot(() => spread(label, { title: 'help' }))
    stop()
    overlay.dispose()
    expect(label.htmlFor).toBe('email')
    expect(label.className).toBe('field')
    expect(label.hidden).toBe(true)
  })

  it('preserves a detached link destination when a later spread changes and disposes', () => {
    const host = document.createElement('div')
    const busy = createSignal(true)
    const stop = render(() => dynamic(() => ({ type: 'a', props: { href: '#setup' } })), host)
    const link = host.querySelector('a')!
    const overlay = createRoot(() => spread(link, () => ({ title: busy() ? 'busy' : 'ready' })))
    stop()
    batch(() => busy(false))
    expect(link.getAttribute('href')).toBe('#setup')
    overlay.dispose()
    expect(link.getAttribute('href')).toBe('#setup')
  })

  it('preserves the anchor destination when its click unmounts the owning VNode', () => {
    const host = document.createElement('div')
    const visible = createSignal(true)
    let clicks = 0
    const stop = render(
      () =>
        dynamic(() =>
          visible()
            ? {
                type: 'a',
                props: {
                  href: '#installation',
                  onClick() {
                    clicks++
                    batch(() => visible(false))
                  },
                  children: 'Installation',
                },
              }
            : null,
        ),
      host,
    )
    document.body.append(host)
    try {
      const link = host.querySelector('a')!
      link.click()
      expect(host.contains(link)).toBe(false)
      expect(link.getAttribute('href')).toBe('#installation')
      host.append(link)
      link.click()
      expect(clicks).toBe(1)
    } finally {
      stop()
      host.remove()
    }
  })

  it('moves the current multi-root contents and cleans only removed instances', () => {
    const host = document.createElement('div')
    const rows = createSignal([1, 2])
    const states = new Map<number, ReturnType<typeof createSignal<number>>>()
    const cleaned: number[] = []
    const Row = (props: Record<string, unknown>): FictNode => {
      const id = props.id as number
      const count = createSignal(0)
      states.set(id, count)
      onCleanup(() => cleaned.push(id))
      return dynamic(() =>
        count() % 2
          ? [
              { type: 'b', props: { children: `${id}:b` } },
              { type: 'i', props: { children: `${id}:i` } },
            ]
          : { type: 'span', props: { children: `${id}:span` } },
      )
    }
    const stop = render(
      () => dynamic(() => rows().map(id => ({ type: Row, key: id, props: { id } }))),
      host,
    )
    batch(() => states.get(1)!(1))
    const [b, i, span] = Array.from(host.querySelectorAll('*'))
    batch(() => rows([2, 1]))
    expect(Array.from(host.querySelectorAll('*'))).toEqual([span, b, i])
    expect(cleaned).toEqual([])
    batch(() => rows([1]))
    expect(Array.from(host.querySelectorAll('*'))).toEqual([b, i])
    expect(cleaned).toEqual([2])
    stop()
    expect(host.childNodes.length).toBe(0)
    expect(cleaned).toEqual([2, 1])
  })

  it('retains authored sites across conditional siblings and matches repeated sites by occurrence', () => {
    const host = document.createElement('div')
    const version = createSignal(0)
    const scope = {}
    let next = 0
    const cleaned: number[] = []
    const component = (tag: string) => () => {
      const id = ++next
      onCleanup(() => cleaned.push(id))
      return { type: tag, props: { children: String(id) } }
    }
    const A = component('i')
    const B = component('b')
    const site = (type: FictVNode['type'], slot: number): FictVNode => ({
      type,
      props: null,
      __fictVNodeScope: scope,
      __fictVNodeSlot: slot,
    })
    const stop = render(
      () =>
        dynamic(() => [
          version() === 1 ? site('em', 1) : null,
          ...(version() < 2 ? [A, B] : [B, A]).map(type => site(type, 2)),
          site(A, 3),
        ]),
      host,
    )
    const initial = Array.from(host.children)
    batch(() => version(1))
    expect(Array.from(host.children).slice(1)).toEqual(initial)
    expect(next).toBe(3)
    expect(cleaned).toEqual([])
    batch(() => version(2))
    expect(host.textContent).toBe('453')
    expect(host.lastElementChild).toBe(initial[2])
    expect(cleaned).toEqual([1, 2])
    stop()
    expect(cleaned).toEqual([1, 2, 4, 5, 3])
  })

  it('updates added and removed component props without unwrapping manual accessors', () => {
    const host = document.createElement('div')
    const accessor = createSignal(7)
    const props = createSignal<Record<string, unknown>>({ label: 'first', value: accessor })
    let calls = 0
    const Child = (p: Record<string, unknown>): FictNode => {
      calls++
      return {
        type: 'span',
        props: { children: dynamic(() => `${p.label}:${p.extra ?? '-'}:${typeof p.value}`) },
      }
    }
    const stop = render(() => dynamic(() => ({ type: Child, key: 'one', props: props() })), host)
    const node = host.querySelector('span')
    batch(() => props({ label: 'second', extra: 'new', value: accessor }))
    expect(host.textContent).toBe('second:new:function')
    batch(() => props({ label: 'third', value: accessor }))
    expect(host.textContent).toBe('third:-:function')
    expect(host.querySelector('span')).toBe(node)
    expect(calls).toBe(1)
    stop()
  })

  it('updates frozen intrinsic prop sets, getters, refs and event handlers', () => {
    const host = document.createElement('div')
    document.body.appendChild(host)
    const count = createSignal(1)
    const version = createSignal(0)
    const refs: (Element | null)[] = []
    const ref = (el: Element | null) => refs.push(el)
    let clicked = ''
    const stop = render(
      () =>
        dynamic(() => ({
          type: 'button',
          key: 'one',
          props: Object.freeze(
            version() === 0
              ? {
                  ref,
                  title: reactive(() => `n${count()}`),
                  disabled: true,
                  'data-bool': false,
                  hidden: true,
                  style: { color: 'red' },
                  onClick: () => (clicked = 'old'),
                  children: 'first',
                }
              : {
                  ref,
                  title: reactive(() => `n${count()}`),
                  disabled: false,
                  'data-bool': true,
                  hidden: false,
                  onClick: () => (clicked = 'new'),
                  children: 'second',
                },
          ),
        })),
      host,
    )
    const button = host.querySelector('button')!
    expect(button.title).toBe('n1')
    expect(button.disabled).toBe(true)
    expect(button.getAttribute('data-bool')).toBe('false')
    batch(() => {
      count(2)
      version(1)
    })
    expect(host.querySelector('button')).toBe(button)
    expect(button.title).toBe('n2')
    expect(button.disabled).toBe(false)
    expect(button.hidden).toBe(false)
    expect(button.getAttribute('data-bool')).toBe('true')
    expect(button.style.color).toBe('')
    expect(button.textContent).toBe('second')
    button.click()
    expect(clicked).toBe('new')
    expect(refs).toEqual([button])
    stop()
    expect(refs).toEqual([button, null])
    host.remove()
  })

  it.each(['effect', 'root'])('preserves a rejected VNode error across %s cleanup', phase => {
    const host = document.createElement('div')
    const rows = createSignal([1])
    const failure = new Error('rejected VNode')
    const secondary = new Error('cleanup failure')
    let reject = true
    const Row = (props: Record<string, unknown>): FictNode => {
      const id = props.id as number
      if (id === 2 && reject) {
        const cleanup = () => {
          throw secondary
        }
        if (phase === 'effect') createEffect(() => cleanup)
        else onCleanup(cleanup)
        throw failure
      }
      return { type: 'span', props: { children: id } }
    }
    const stop = render(
      () => dynamic(() => rows().map(id => ({ type: Row, key: id, props: { id } }))),
      host,
    )
    const original = host.querySelector('span')
    const report = vi.spyOn(console, 'error').mockImplementation(() => {})
    try {
      expect(() => batch(() => rows([1, 2]))).toThrow(failure)
      expect(report).toHaveBeenCalledWith(expect.any(String), secondary)
      expect(host.textContent).toBe('1')
      reject = false
      batch(() => rows([1, 2]))
      expect(host.querySelector('span')).toBe(original)
      expect(host.textContent).toBe('12')
    } finally {
      report.mockRestore()
      stop()
    }
  })

  it('rolls back failed preparation while retaining committed rows', () => {
    const host = document.createElement('div')
    const rows = createSignal([1])
    const source = createSignal(0)
    const cleanups: number[] = []
    let effects = 0
    const Row = (props: Record<string, unknown>): FictNode => {
      const id = props.id as number
      createEffect(() => {
        source()
        effects++
      })
      onCleanup(() => cleanups.push(id))
      if (id === 3) throw new Error('rejected row')
      return { type: 'span', props: { children: id } }
    }
    const stop = render(
      () => dynamic(() => rows().map(id => ({ type: Row, key: id, props: { id } }))),
      host,
    )
    const original = host.querySelector('span')
    expect(() => batch(() => rows([1, 2, 3]))).toThrow('rejected row')
    expect(host.querySelector('span')).toBe(original)
    expect(host.textContent).toBe('1')
    expect(cleanups.sort()).toEqual([2, 3])
    const before = effects
    batch(() => source(1))
    expect(effects).toBe(before + 1)
    batch(() => rows([1, 2]))
    expect(host.querySelector('span')).toBe(original)
    expect(host.textContent).toBe('12')
    stop()
  })

  it('flushes nested mounts after the complete new range is inserted', () => {
    const host = document.createElement('div')
    const rows = createSignal([1])
    const placements: boolean[] = []
    const Child = (): FictNode => {
      const element = document.createElement('span')
      onMount(() => {
        placements.push(host.contains(element))
      })
      return element
    }
    const Row = (): FictNode => dynamic(() => ({ type: Child, props: {} }))
    const stop = render(
      () => dynamic(() => rows().map(id => ({ type: Row, key: id, props: {} }))),
      host,
    )
    batch(() => rows([1, 2]))
    expect(placements).toEqual([true, true])
    stop()
  })

  it('finishes all instance disposal when one cleanup throws', () => {
    const host = document.createElement('div')
    const rows = createSignal([1, 2])
    const cleaned: number[] = []
    const Row = (props: Record<string, unknown>): FictNode => {
      const id = props.id as number
      onCleanup(() => {
        cleaned.push(id)
        if (id === 1) throw new Error('cleanup failure')
      })
      return { type: 'span', props: { children: id } }
    }
    const stop = render(
      () => dynamic(() => rows().map(id => ({ type: Row, key: id, props: { id } }))),
      host,
    )
    expect(() => batch(() => rows([]))).toThrow('cleanup failure')
    expect(cleaned).toEqual([1, 2])
    expect(host.textContent).toBe('')
    stop()
  })

  it('consumes an unkeyed site even when its first occurrence changes type', () => {
    const host = document.createElement('div')
    const scope = {}
    const tags = createSignal(['input'])
    const stop = render(
      () =>
        dynamic(() =>
          tags().map(type => ({
            type,
            props: {},
            __fictVNodeScope: scope,
            __fictVNodeSlot: 1,
          })),
        ),
      host,
    )
    const original = host.firstElementChild
    try {
      batch(() => tags(['b', 'input']))
      expect(host.children).toHaveLength(2)
      expect(host.lastElementChild).not.toBe(original)
    } finally {
      stop()
    }
  })

  it('keeps the first compatible unused occurrence of each duplicate key', () => {
    const host = document.createElement('div')
    const tags = createSignal(['input', 'b', 'input', 'b', 'input'])
    const stop = render(
      () => dynamic(() => tags().map(type => ({ type, props: {}, key: 'shared' }))),
      host,
    )
    const original = Array.from(host.children)
    try {
      for (const permutation of [
        [1, 3, 0, 2, 4],
        [0, 1, 2, 3, 4],
        [0, 2, 4, 1, 3],
      ]) {
        batch(() => tags(permutation.map(i => original[i]!.localName)))
        permutation.forEach((id, index) => expect(host.children[index]).toBe(original[id]))
      }
    } finally {
      stop()
    }
  })

  it('keeps numeric and string keys distinct, with deterministic duplicate occurrences', () => {
    const host = document.createElement('div')
    const nodes = createSignal<FictVNode[]>([
      { type: 'input', key: 1, props: {} },
      { type: 'input', key: '1', props: {} },
      { type: 'input', key: 1, props: {} },
    ])
    const stop = render(() => {
      const div = document.createElement('div')
      createChildBinding(div, nodes, createElement)
      return div
    }, host)
    const inputs = Array.from(host.querySelectorAll('input'))
    batch(() => nodes([nodes()[1]!, nodes()[0]!, nodes()[2]!]))
    expect(Array.from(host.querySelectorAll('input'))).toEqual([inputs[1], inputs[0], inputs[2]])
    stop()
  })

  it('reconciles reactive-wrapped keyed VNodes inside insert() arrays', () => {
    const host = document.createElement('div')
    document.body.append(host)
    const rows = createSignal([
      { id: 1, label: 'A0' },
      { id: 2, label: 'B' },
    ])
    const dynamicKey = createSignal('k1')
    const stop = render(() => {
      const ul = document.createElement('ul')
      const marker = document.createComment('fict:insert')
      ul.append(marker)
      insert(
        ul,
        () => [
          ...rows().map(row =>
            dynamic(() => ({
              type: 'li',
              key: row.id,
              props: {
                children: [dynamic(() => row.label), { type: 'input', props: {} }],
              },
            })),
          ),
          dynamic(() => ({
            type: 'li',
            key: dynamicKey(),
            props: { children: dynamicKey() },
          })),
        ],
        marker,
        createElement,
      )
      return ul
    }, host)
    try {
      const initialItems = Array.from(host.querySelectorAll('li'))
      const secondInput = initialItems[1]!.querySelector('input')!
      secondInput.value = 'draft'
      secondInput.focus()

      batch(() =>
        rows([
          { id: 2, label: 'B' },
          { id: 1, label: 'A1' },
        ]),
      )
      const reorderedItems = Array.from(host.querySelectorAll('li'))
      expect(reorderedItems[0]).toBe(initialItems[1])
      expect(reorderedItems[1]).toBe(initialItems[0])
      expect(reorderedItems[1]!.textContent).toBe('A1')
      expect(reorderedItems[0]!.querySelector('input')).toBe(secondInput)
      expect(secondInput.value).toBe('draft')
      expect(document.activeElement).toBe(secondInput)
      expect(reorderedItems[2]).toBe(initialItems[2])

      batch(() => dynamicKey('k2'))
      const keyChangedItems = Array.from(host.querySelectorAll('li'))
      expect(keyChangedItems[0]).toBe(initialItems[1])
      expect(keyChangedItems[2]).not.toBe(initialItems[2])
      expect(keyChangedItems[2]!.textContent).toBe('k2')
    } finally {
      stop()
      host.remove()
    }
  })

  it('guards cyclic reactive entries inside insert() arrays', () => {
    const host = document.createElement('div')
    const cyclic: FictNode = dynamic(() => cyclic)
    const stop = render(() => {
      const div = document.createElement('div')
      insert(div, () => [cyclic, 'ok'], createElement)
      return div
    }, host)
    expect(host.textContent).toBe('ok')
    stop()
  })
})

it('reports missing VNode hydration markers and repairs within the child range', () => {
  const host = document.createElement('div')
  const html = '<!--fict:child-start--><span>server</span><!--fict:child--><i>after</i>'
  const count = createSignal(0)
  const app = () =>
    createElement([
      dynamic(() => ({ type: 'span', props: { children: count() } })),
      { type: 'i', props: { children: 'after' } },
    ])
  host.innerHTML = html
  expect(() => hydrateComponent(app, host, { strictHydration: true })).toThrow(/VNode/)
  host.innerHTML = html
  const after = host.querySelector('i')
  const issues: string[] = []
  const stop = hydrateComponent(app, host, { onHydrationIssue: issue => issues.push(issue.code) })
  const span = host.querySelector('span')
  expect(issues).toEqual(['node_type_mismatch'])
  expect(host.textContent).toBe('0after')
  expect(host.querySelector('i')).toBe(after)
  batch(() => count(1))
  expect(host.querySelector('span')).toBe(span)
  expect(host.textContent).toBe('1after')
  stop()
})
