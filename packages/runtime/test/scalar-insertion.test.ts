import { describe, expect, it, vi } from 'vitest'

import { createSignal } from '../src/advanced'
import { batch } from '../src/index'
import {
  __fictDisableSSR,
  __fictEnableSSR,
  __fictInsertScalar,
  __fictTemplatePath,
  hydrateComponent,
  template,
} from '../src/internal'
import { createRootContext, destroyRoot, withRootContext } from '../src/lifecycle'
import { registerSelectValueSetter } from '../src/select-value'

describe('compiled scalar text insertions', () => {
  it('keeps sibling nodes, anchors and text identity across updates and releases its owner', () => {
    const doc = document.implementation.createHTMLDocument()
    const el = doc.createElement('button')
    el.innerHTML = 'before <!----><i>after</i>'
    const [prefix, marker, suffix] = Array.from(el.childNodes)
    const root = createRootContext()
    const value = createSignal<number | string | bigint>(0)
    const read = vi.fn(() => value())
    withRootContext(root, () => __fictInsertScalar(el, read, marker!))
    const text = marker!.previousSibling!
    expect(text.ownerDocument).toBe(doc)
    expect(text.textContent).toBe('0')
    for (const next of [1, '<&>', '', -0, Number.NaN, 123456789123456789n]) {
      batch(() => value(next))
      expect(Array.from(el.childNodes)).toEqual([prefix, text, marker, suffix])
      expect(marker!.previousSibling).toBe(text)
      expect(text.textContent).toBe(String(next))
    }
    destroyRoot(root)
    expect(Array.from(el.childNodes)).toEqual([prefix, marker, suffix])
    read.mockClear()
    batch(() => value(42))
    expect(read).not.toHaveBeenCalled()
  })

  it('keeps a controlled select synchronized on mount, change and release', () => {
    const select = document.createElement('select')
    const option = select.appendChild(document.createElement('option'))
    const marker = option.appendChild(document.createComment(''))
    const log: string[] = []
    registerSelectValueSetter(select, () => log.push(option.value))
    const root = createRootContext()
    const label = createSignal('red')
    withRootContext(root, () => __fictInsertScalar(option, label, marker))
    batch(() => label('blue'))
    destroyRoot(root)
    expect(log).toEqual(['red', 'blue', ''])
  })

  it('rolls back the actual inserted clone when the select setter rejects it', () => {
    const select = document.createElement('select')
    const option = select.appendChild(document.createElement('option'))
    const marker = option.appendChild(document.createComment(''))
    const root = createRootContext()
    vi.spyOn(option, 'insertBefore').mockImplementationOnce(() => {
      throw new Error('first insertion rejected')
    })
    const sync = vi.fn().mockImplementationOnce(() => {
      expect(option.value).toBe('first')
      throw new Error('selection rejected')
    })
    registerSelectValueSetter(select, sync)
    expect(() =>
      withRootContext(root, () => __fictInsertScalar(option, () => 'first', marker)),
    ).toThrow('selection rejected')
    expect(Array.from(option.childNodes)).toEqual([marker])
    expect(sync).toHaveBeenCalledTimes(2)
    destroyRoot(root)
  })

  it('claims the existing server text and updates it after strict hydration', () => {
    const host = document.createElement('div')
    const make = template('<button><!----></button>')
    const value = createSignal(1)
    const view = () => {
      const el = make() as Element
      __fictInsertScalar(el, value, __fictTemplatePath(el, [0])!)
      return el
    }
    const root = createRootContext()
    __fictEnableSSR(false)
    try {
      host.append(withRootContext(root, view))
    } finally {
      __fictDisableSSR()
    }
    const html = host.innerHTML
    destroyRoot(root)
    expect(html).toBe('<button>1<!----></button>')
    host.innerHTML = html
    const text = host.firstChild!.firstChild!
    const stop = hydrateComponent(view, host, { strictHydration: true })
    expect(host.firstChild!.firstChild).toBe(text)
    batch(() => value(2))
    expect(text.textContent).toBe('2')
    stop()
    batch(() => value(3))
    expect(text.textContent).toBe('2')
  })

  it.each([true, false])(
    'uses the normal hydration mismatch policy (strict = %s)',
    strictHydration => {
      const host = document.createElement('main')
      host.innerHTML = '<b>server<!----></b>'
      const make = template('<b><!----></b>')
      const issues: string[] = []
      const hydrate = () =>
        hydrateComponent(
          () => {
            const el = make() as Element
            __fictInsertScalar(el, () => 'client', __fictTemplatePath(el, [0])!)
            return el
          },
          host,
          { strictHydration, onHydrationIssue: issue => issues.push(issue.code) },
        )
      if (strictHydration) expect(hydrate).toThrow(/hydration/i)
      else {
        const stop = hydrate()
        expect(host.innerHTML).toBe('<b>client<!----></b>')
        stop()
      }
      expect(issues).toEqual(['text_mismatch'])
    },
  )
})
