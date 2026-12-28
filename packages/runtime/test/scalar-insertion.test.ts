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

  it('owns a missing slot after a template loses its marker', () => {
    const host = document.createElement('article')
    const prefix = host.appendChild(document.createElement('i'))
    const marker = __fictTemplatePath(host, [1])
    expect(marker).toBeNull()
    const value = createSignal('ready')
    const root = createRootContext()
    withRootContext(root, () => __fictInsertScalar(host, value, marker))
    expect(host.innerHTML).toBe('<i></i>ready<!--fict:insert-->')
    const text = prefix.nextSibling
    batch(() => value('next'))
    expect(text?.textContent).toBe('next')
    expect(prefix.nextSibling).toBe(text)
    destroyRoot(root)
    expect(Array.from(host.childNodes)).toEqual([prefix])
    batch(() => value('done'))
    expect(text?.textContent).toBe('next')
  })

  it('removes a replacement marker when the first scalar read fails', () => {
    const host = document.createElement('article')
    const root = createRootContext()
    const read = () => {
      throw new Error('unreadable')
    }
    expect(() => withRootContext(root, () => __fictInsertScalar(host, read, null))).toThrow(
      'unreadable',
    )
    expect(host.childNodes).toHaveLength(0)
    destroyRoot(root)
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

  it.each(['', 'value'])(
    'claims a scalar between static siblings (%j) and releases only that node',
    initial => {
      const host = document.createElement('main')
      host.innerHTML = '<b>prefix' + initial + '<!---->suffix</b>'
      const prefix = host.firstChild!.firstChild
      const marker = prefix!.nextSibling!
      const suffix = marker.nextSibling!
      const value = createSignal(initial)
      const make = template('<b>prefix<!---->suffix</b>')
      const stop = hydrateComponent(
        () => {
          const el = make() as Element
          __fictInsertScalar(el, value, __fictTemplatePath(el, [1])!)
          return el
        },
        host,
        { strictHydration: true },
      )
      const text = marker.previousSibling!
      expect(text.nodeType).toBe(3)
      expect(text.textContent).toBe(initial)
      expect(text.previousSibling).toBe(prefix)
      batch(() => value('updated'))
      expect(marker.previousSibling).toBe(text)
      expect(text.textContent).toBe('updated')
      expect(host.innerHTML).toBe('<b>prefixupdated<!---->suffix</b>')
      stop()
      expect(Array.from(host.firstChild!.childNodes)).toEqual([prefix, marker, suffix])
    },
  )

  it('adopts the repaired text even if an issue handler replaces the server node', () => {
    const host = document.createElement('main')
    host.innerHTML = '<b>server<!----></b>'
    const old = host.firstChild!.firstChild!
    const value = createSignal('client')
    const make = template('<b><!----></b>')
    const issues: string[] = []
    const stop = hydrateComponent(
      () => {
        const el = make() as Element
        __fictInsertScalar(el, value, __fictTemplatePath(el, [0])!)
        return el
      },
      host,
      {
        onHydrationIssue: issue => {
          issues.push(issue.code)
          old.parentNode?.removeChild(old)
        },
      },
    )
    expect(issues).toEqual(['text_mismatch'])
    const repaired = host.firstChild!.firstChild!
    expect(repaired).not.toBe(old)
    expect(host.innerHTML).toBe('<b>client<!----></b>')
    batch(() => value('later'))
    expect(repaired.textContent).toBe('later')
    stop()
    expect(host.innerHTML).toBe('<b><!----></b>')
  })

  it('rolls back extra server nodes without removing a node taken by the issue handler', () => {
    const host = document.createElement('main')
    host.innerHTML = '<b>first<i></i><u></u><!----></b>'
    const moved = document.createElement('section')
    const extra = host.querySelector('i')!
    const make = template('<b><!----></b>')
    expect(() =>
      hydrateComponent(
        () => {
          const el = make() as Element
          __fictInsertScalar(el, () => 'first', __fictTemplatePath(el, [0])!)
          return el
        },
        host,
        {
          onHydrationIssue(issue) {
            expect(issue.code).toBe('node_extra')
            moved.appendChild(extra)
            throw new Error('aborted')
          },
        },
      ),
    ).toThrow('aborted')
    expect(host.innerHTML).toBe('<b><!----></b>')
    expect(moved.firstChild).toBe(extra)
  })

  it('removes claimed siblings and stops updates if a later claim fails', () => {
    const host = document.createElement('main')
    host.innerHTML = '<b>first<!---->second<!----></b>'
    const value = createSignal('first')
    const make = template('<b><!----><!----></b>')
    const text = host.firstChild!.firstChild!
    expect(() =>
      hydrateComponent(
        () => {
          const el = make() as Element
          const first = __fictTemplatePath(el, [0])!
          const second = __fictTemplatePath(el, [1])!
          __fictInsertScalar(el, value, first)
          __fictInsertScalar(el, () => 'client', second)
          return el
        },
        host,
        { strictHydration: true },
      ),
    ).toThrow(/hydration/i)
    batch(() => value('after'))
    expect(text.textContent).toBe('first')
    expect(host.innerHTML).toBe('<b><!----><!----></b>')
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
