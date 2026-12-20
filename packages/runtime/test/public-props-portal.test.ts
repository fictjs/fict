import { describe, expect, expectTypeOf, it, vi } from 'vitest'

import {
  batch,
  createPortal,
  createRoot,
  mergeProps,
  onCleanup,
  onDestroy,
  onMount,
  prop,
  type MergedProps,
} from '../src/index'
import { createScope, createSignal } from '../src/advanced'
import { __fictProp, createPropsProxy, mergeProps as mergeSpread } from '../src/internal'
import { materializePropsForSnapshot } from '../src/props-copy'

const tick = () => new Promise<void>(resolve => queueMicrotask(resolve))

describe('public portal and props contracts', () => {
  it('keeps receivers and prop descriptors local during nested proxy reads', () => {
    const left = createPropsProxy({ label: 'left', count: __fictProp(() => 1) })
    const right = createPropsProxy({
      label: 'right',
      count: __fictProp(() => 2),
      get text() {
        return [this.label, left.label, this.count]
      },
    })
    const child = Object.create(right)
    Object.defineProperty(child, 'label', { value: 'child' })
    expect(child.text).toEqual(['child', 'left', 2])
    expect(right.text).toEqual(['right', 'left', 2])
    expect(Object.getOwnPropertyDescriptor(left, 'count')?.value).toBe(1)
    expect(Object.getOwnPropertyDescriptor(right, 'count')?.value).toBe(2)
  })

  for (const selector of [false, true]) {
    it(`renders, updates and disposes through the public portal signature (selector=${selector})`, async () => {
      const target = document.createElement('div')
      target.id = 'public-portal-target'
      document.body.appendChild(target)
      const label = createSignal('first')
      const root = createRoot(() =>
        createPortal(
          () => ({ type: 'span', props: { children: label() } }),
          selector ? '#public-portal-target' : target,
        ),
      )
      try {
        expect(target.textContent).toBe('first')
        label('second')
        await tick()
        expect(target.textContent).toBe('second')
        root.dispose()
        expect(target.childNodes.length).toBe(0)
        root.value.dispose()
      } finally {
        root.dispose()
        target.remove()
      }
    })
  }

  it.each(['handle', 'parent', 'render', 'insert'])(
    'releases uncommitted portal work on synchronous disposal during %s',
    phase => {
      const target = document.body.appendChild(document.createElement('div'))
      const page = createSignal(0)
      const bus = new EventTarget()
      const mounted: number[] = []
      const cleaned: number[] = []
      const received: number[] = []
      const refs: number[] = []
      let stop!: () => void
      if (phase === 'insert') {
        customElements.define(
          'dispose-on-portal-insert',
          class extends HTMLElement {
            connectedCallback() {
              stop()
            }
          },
        )
      }
      const parent = createRoot(() =>
        createPortal(() => {
          const id = page()
          onCleanup(() => {
            cleaned.push(id)
            if (id === 0 && (phase === 'handle' || phase === 'parent')) stop()
          })
          if (phase === 'render' && id === 1) stop()
          onMount(() => {
            mounted.push(id)
            const listen = () => received.push(id)
            bus.addEventListener('ping', listen)
            return () => bus.removeEventListener('ping', listen)
          })
          return {
            type: phase === 'insert' && id === 1 ? 'dispose-on-portal-insert' : 'span',
            props: {
              ref: (node: Element | null) => {
                if (node) refs.push(id)
              },
              children: id,
            },
          }
        }, target),
      )
      stop = phase === 'parent' ? parent.dispose : parent.value.dispose
      try {
        bus.dispatchEvent(new Event('ping'))
        batch(() => page(1))
        batch(() => page(2))
        parent.dispose()
        parent.value.dispose()
        bus.dispatchEvent(new Event('ping'))
        expect(target.childNodes).toHaveLength(0)
        expect(received).toEqual([0])
        expect(mounted).toEqual([0])
        expect(refs).toEqual([0])
        expect(cleaned).toEqual([0, 1])
      } finally {
        parent.dispose()
        target.remove()
      }
    },
  )

  it.each(['ref', 'mount'])(
    'cancels remaining portal callbacks when the owner stops during the first %s',
    phase => {
      const target = document.createElement('div')
      const parent = createScope()
      const events: string[] = []
      const portal = parent.run(() =>
        createPortal(() => {
          onCleanup(() => events.push('cleanup'))
          onMount(() => {
            events.push('mount')
            if (phase === 'mount') parent.stop()
            return () => events.push('unmount')
          })
          onMount(() => {
            events.push('late mount')
          })
          return ['b', 'i'].map(type => ({
            type,
            props: {
              ref: (node: Element | null) => {
                events.push(node ? type : '-' + type)
                if (node && type === 'b' && phase === 'ref') parent.stop()
              },
            },
          }))
        }, target),
      )
      portal.dispose()
      parent.stop()
      expect(target.childNodes).toHaveLength(0)
      expect(events.filter(event => !event.startsWith('-'))).toEqual(
        phase === 'ref' ? ['b', 'cleanup'] : ['b', 'i', 'mount', 'cleanup', 'unmount'],
      )
      expect(events.filter(event => event.startsWith('-'))).toEqual(
        phase === 'ref' ? ['-b'] : ['-i', '-b'],
      )
    },
  )

  it('removes the marker if the owner stops during initial portal preparation', () => {
    const target = document.createElement('div')
    const parent = createScope()
    const log: string[] = []
    const portal = parent.run(() =>
      createPortal(() => {
        onCleanup(() => log.push('cleanup'))
        onMount(() => {
          log.push('mount')
        })
        parent.stop()
        return 'late'
      }, target),
    )
    try {
      expect(log).toEqual(['cleanup'])
      expect(target.childNodes).toHaveLength(0)
    } finally {
      portal.dispose()
    }
  })

  it.each(['node', 'array', 'fragment', 'sibling', 'error'])(
    'leaves existing DOM in place when a portal replacement is cancelled (%s)',
    kind => {
      const parent = createScope()
      const target = document.createElement('div')
      const source = kind === 'sibling' ? target : document.createElement('aside')
      const button = source.appendChild(document.createElement('button'))
      const after = source.appendChild(document.createTextNode('after'))
      const fragment = document.createDocumentFragment()
      if (kind === 'fragment') fragment.append(button, after)
      const origin = button.parentNode
      const next = createSignal(false)
      const cleaned: boolean[] = []
      const portal = parent.run(() =>
        createPortal(() => {
          const replacing = next()
          onCleanup(() => {
            cleaned.push(replacing)
            if (replacing) return
            if (kind === 'error') throw new Error('failed to retire previous portal')
            parent.stop()
          })
          if (!replacing) return 'previous'
          if (kind === 'array') return ['before', [button], after]
          return kind === 'fragment' ? fragment : button
        }, target),
      )
      try {
        const replace = () => batch(() => next(true))
        if (kind === 'error') expect(replace).toThrow('failed to retire previous portal')
        else replace()
        expect(button.parentNode).toBe(origin)
        expect(button.nextSibling).toBe(after)
        expect(cleaned).toEqual([false, true])
      } finally {
        portal.dispose()
        parent.stop()
      }
      expect(target.textContent).toBe(kind === 'sibling' ? 'after' : '')
    },
  )

  it('moves mixed portal children on a successful commit and removes them on disposal', () => {
    const source = document.createElement('aside')
    const button = source.appendChild(document.createElement('button'))
    button.textContent = 'live'
    const target = document.createElement('div')
    const next = createSignal(false)
    const portal = createPortal(
      () => (next() ? [0, [false, button], null, { type: 'i', props: { children: '!' } }] : 'old'),
      target,
    )
    try {
      batch(() => next(true))
      expect(target.querySelector('button')).toBe(button)
      expect(target.textContent).toBe('0live!')
      expect(target.childNodes).toHaveLength(4)
    } finally {
      portal.dispose()
    }
    expect(target.childNodes).toHaveLength(0)
  })

  it.each(['render', 'mount'])('removes the rejected portal without masking a %s error', phase => {
    const host = document.createElement('div')
    const initial = document.createTextNode('untouched')
    host.append(initial)
    const failure = new Error(phase)
    const cleanup = vi.fn(() => {
      throw new Error('cleanup')
    })
    const logger = vi.spyOn(console, 'error').mockImplementation(() => {
      throw new Error('logger')
    })
    try {
      expect(() =>
        createPortal(() => {
          onDestroy(cleanup)
          if (phase === 'render') throw failure
          onMount(() => {
            throw failure
          })
          return 'new'
        }, host),
      ).toThrow(failure)
      expect(host.childNodes).toHaveLength(1)
      expect(host.firstChild).toBe(initial)
      expect(cleanup).toHaveBeenCalledOnce()
      expect(logger).toHaveBeenCalledOnce()
    } finally {
      logger.mockRestore()
    }
  })

  it('can retry a portal update after both preparation and cleanup failed', () => {
    const host = document.createElement('div')
    const value = createSignal(0)
    const failure = new Error('portal')
    const cleanup = new Error('cleanup')
    const logger = vi.spyOn(console, 'error').mockImplementation(() => {})
    const portal = createPortal(() => {
      if (value() === 1) {
        onDestroy(() => {
          throw cleanup
        })
        throw failure
      }
      return String(value())
    }, host)
    try {
      const previous = host.firstChild
      expect(() => batch(() => value(1))).toThrow(failure)
      expect(host.firstChild).toBe(previous)
      expect(host.textContent).toBe('0')
      expect(logger).toHaveBeenCalledWith(expect.any(String), cleanup)
      batch(() => value(2))
      expect(host.textContent).toBe('2')
    } finally {
      logger.mockRestore()
      portal.dispose()
    }
    expect(host.childNodes).toHaveLength(0)
  })

  it('reports a missing selector before running portal children', () => {
    let calls = 0
    expect(() =>
      createPortal(() => {
        calls++
        return 'content'
      }, '#missing-portal-target'),
    ).toThrow('Portal target not found: #missing-portal-target')
    expect(calls).toBe(0)
  })

  it('preserves merged property types and later-source overrides', () => {
    const token = Symbol('token')
    const merged = mergeProps({ title: 'hello', value: 1 }, { value: 'two', [token]: true })
    expectTypeOf(merged.title).toEqualTypeOf<string>()
    expectTypeOf(merged.value).toEqualTypeOf<string>()
    expectTypeOf(merged[token]).toEqualTypeOf<boolean>()
    expectTypeOf<MergedProps<[{ name: string }, { count: number }]>>().toEqualTypeOf<{
      name: string
      count: number
    }>()
    const optional: { value?: boolean } = {}
    const defaults = mergeProps({ value: 1 }, optional, null, undefined)
    expectTypeOf(defaults.value).toEqualTypeOf<number | boolean>()
    expect(defaults.value).toBe(1)
    expect(merged.value).toBe('two')
    const sources: { name: string }[] = []
    const empty = mergeProps(...sources)
    expectTypeOf(empty.name).toEqualTypeOf<string | undefined>()
    expect(empty.name).toBeUndefined()

    const dynamic = mergeProps(prop(() => ({ label: 'dynamic' })))
    expectTypeOf(dynamic.label).toEqualTypeOf<string>()
    expect(dynamic.label).toBe('dynamic')
  })
})

it('resolves undefined defaults lazily across strings, symbols, getters and dynamic sources', () => {
  const token = Symbol('token')
  const value = createSignal<string | null | undefined>(undefined)
  let fallbackReads = 0
  const fallback = prop(() => {
    fallbackReads++
    return 'fallback'
  })
  const dynamic = prop(() => ({ label: value(), [token]: value() }))
  const merged = mergeProps(
    { label: fallback, [token]: 'symbol', zero: 1, empty: 'filled' },
    dynamic,
    { zero: 0, empty: '' },
  )
  expect(fallbackReads).toBe(0)
  expectTypeOf(merged.label).toEqualTypeOf<string | null>()
  expect(merged.label).toBe('fallback')
  expect(merged[token]).toBe('symbol')
  expect(merged.zero).toBe(0)
  expect(merged.empty).toBe('')
  expect(fallbackReads).toBe(1)
  value('override')
  expect(merged.label).toBe('override')
  expect(merged[token]).toBe('override')
  expect(fallbackReads).toBe(1)
  value(null)
  expect(merged.label).toBeNull()
  value(undefined)
  expect(merged.label).toBe('fallback')
  expect(Object.getOwnPropertyDescriptor(merged, 'label')?.value).toBe('fallback')
  expect(materializePropsForSnapshot(merged).label).toBe('fallback')
  const spread = createPropsProxy(mergeSpread({ label: 'fallback' }, { label: undefined }))
  expect(spread.label).toBeUndefined()
  expect(materializePropsForSnapshot(spread).label).toBeUndefined()
})
