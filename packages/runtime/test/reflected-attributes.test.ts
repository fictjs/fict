import { afterEach, describe, expect, it, vi } from 'vitest'

import type { FictNode } from '../src/types'

afterEach(() => {
  vi.unstubAllEnvs()
  vi.resetModules()
})

describe.each(['production', 'development'])('native attributes in %s', mode => {
  async function loadRuntime() {
    vi.stubEnv('NODE_ENV', mode)
    vi.resetModules()
    const { batch, render } = await import('../src/index')
    const { createSignal, reactive } = await import('../src/advanced')
    const { assign, spread } = await import('../src/compiled-props')
    return { batch, render, createSignal, reactive, assign, spread }
  }

  it.each(['direct', 'spread', 'retained'])(
    'removes reflected attributes on %s bindings',
    async path => {
      const { batch, render, createSignal, reactive, spread } = await loadRuntime()
      const host = document.createElement('div')
      const phase = createSignal(0)
      const values = {
        title: 'hint',
        id: 'field',
        name: 'user',
        placeholder: 'guest',
        maxLength: 10,
        tabIndex: 3,
        draggable: false,
        contentEditable: false,
        'aria-checked': false,
        autoFocus: true,
        required: true,
      }
      const read = (value: unknown) => (phase() === 1 ? undefined : phase() === 3 ? null : value)
      const props = () =>
        phase() === 1
          ? {}
          : Object.fromEntries(Object.entries(values).map(([key, value]) => [key, read(value)]))
      const stop = render(() => {
        if (path === 'spread') {
          const el = document.createElement('input')
          spread(el, props)
          return el
        }
        if (path === 'retained') {
          return reactive(() => ({ type: 'input', props: props() })) as unknown as FictNode
        }
        return {
          type: 'input',
          props: Object.fromEntries(
            Object.entries(values).map(([key, value]) => [key, reactive(() => read(value))]),
          ),
        }
      }, host)
      try {
        const input = host.querySelector('input')!
        for (const step of [0, 1, 2, 3, 4]) {
          batch(() => phase(step))
          expect(host.firstElementChild).toBe(input)
          for (const [key, value] of Object.entries(values)) {
            const attr = value === true ? '' : String(value)
            expect(input.getAttribute(key), key).toBe(step % 2 ? null : attr)
          }
        }
      } finally {
        stop()
      }
    },
  )

  it('associates inputs through attributes backed by read-only IDL properties', async () => {
    const { assign, render } = await loadRuntime()
    const host = document.createElement('div')
    host.innerHTML = '<form id="cart"></form><datalist id="items"></datalist><section></section>'
    document.body.appendChild(host)
    const section = host.querySelector('section')!
    const props = { form: 'cart', list: 'items' }
    try {
      const stop = render(() => ({ type: 'input', props }), section)
      try {
        const input = section.querySelector('input')!
        expect(input.form).toBe(host.querySelector('form'))
        expect(input.list).toBe(host.querySelector('datalist'))
        assign(input, {}, false, false, { ...props })
        expect(input.form).toBeNull()
        expect(input.list).toBeNull()
        assign(input, props)
        expect(input.form).toBe(host.querySelector('form'))
        expect(input.list).toBe(host.querySelector('datalist'))
      } finally {
        stop()
      }
    } finally {
      host.remove()
    }
  })

  it('keeps live state, forced properties and custom setters separate from attributes', async () => {
    const { assign } = await loadRuntime()
    const input = document.createElement('input')
    const previous = {}
    assign(
      input,
      {
        value: 'X',
        indeterminate: true,
        checked: true,
        defaultchecked: true,
        'prop:title': 'text',
        'attr:disabled': false,
      },
      false,
      false,
      previous,
    )
    expect(input.value).toBe('X')
    expect(input.indeterminate).toBe(true)
    expect(input.checked).toBe(true)
    expect(input.defaultChecked).toBe(true)
    expect(input.disabled).toBe(false)
    assign(input, {}, false, false, previous)
    expect(input.value).toBe('')
    expect(input.indeterminate).toBe(false)
    expect(input.checked).toBe(false)
    expect(input.defaultChecked).toBe(false)
    expect(input.getAttribute('title')).toBe('')

    const custom = document.createElement('custom-field')
    const write = vi.fn()
    Object.defineProperty(custom, 'title', { set: write })
    assign(custom, { title: 'custom' })
    expect(write).toHaveBeenCalledWith('custom')
    expect(custom.hasAttribute('title')).toBe(false)
  })
})
