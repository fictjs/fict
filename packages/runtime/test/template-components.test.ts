import { describe, expect, it, vi } from 'vitest'

import { batch, onDestroy, onMount } from '../src/index'
import { __fictEnterHydration, __fictExitHydration } from '../src/hydration'
import {
  __fictCreateTemplate,
  __fictDisableSSR,
  __fictEnableSSR,
  __fictRenderTemplate,
  __fictUseContext,
  __fictUseSignal,
  bindProperty,
  template,
} from '../src/internal'
import { getCurrentRoot } from '../src/lifecycle'

describe('compiled component template ownership', () => {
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
