import { describe, expect, it, vi } from 'vitest'

import { createSignal } from '../src/advanced'
import { batch, createEffect, onDestroy, onMount } from '../src/index'
import {
  __fictBindStringAttribute,
  __fictCreateTemplate,
  __fictDisableSSR,
  __fictEnableSSR,
  __fictInsertTemplate,
  __fictRenderTemplate,
  __fictTemplatePath,
  addEventListener as addListener,
  bindProperty,
  createElement,
  hydrateComponent,
  insert,
  resolvePath,
  setAttr,
  template,
} from '../src/internal'
import {
  createRootContext,
  destroyRoot,
  getCurrentRoot,
  registerErrorHandler,
  withRootContext,
} from '../src/lifecycle'
import { registerSelectValueSetter } from '../src/select-value'

vi.mock('../src/environment', () => ({ isDev: false }))

describe('production literal template slots', () => {
  it('walks fresh paths through template contents without changing the general resolver', () => {
    const clone = template('<div><template><b></b><i></i></template></div>')()
    const inner = (clone.firstChild as HTMLTemplateElement).content.lastChild
    expect(__fictTemplatePath(clone, [0, 1])).toBe(inner)
    expect(__fictTemplatePath(clone, [])).toBe(clone)
    for (const path of [
      [0, -1],
      [0, NaN],
      [0, 0.5],
      [0, 2],
      [1, 0],
    ]) {
      expect(__fictTemplatePath(clone, path)).toBeNull()
    }
    const ordinary = template(
      '<div><!--fict:slot:start--><i></i><!--fict:slot:end--><b></b></div>',
    )()
    expect(resolvePath(ordinary, [1])).toBe(ordinary.lastChild)
    expect(__fictTemplatePath(ordinary, [1])).toBe(ordinary.childNodes[1])
  })

  it('walks ordinary client rows without reading tag names at every path step', () => {
    const row = template('<div><span></span><span><b></b></span></div>')()
    const cell = row.lastChild as Element
    const child = cell.firstChild
    const rootName = vi.spyOn(row as Element, 'localName', 'get')
    const cellName = vi.spyOn(cell, 'localName', 'get')
    try {
      expect(__fictTemplatePath(row, [1, 0])).toBe(child)
      expect(resolvePath(row, [1, 0], true)).toBe(child)
      expect(rootName).not.toHaveBeenCalled()
      expect(cellName).not.toHaveBeenCalled()
    } finally {
      rootName.mockRestore()
      cellName.mockRestore()
    }
  })

  it('only skips nested server ranges on logical walks', () => {
    const el = template(
      '<div><p><!--fict:slot:start--><!--fict:slot:start-->x<!--fict:slot:end--><!--fict:slot:end--><i></i></p></div>',
    )()
    const paragraph = el.firstChild!
    expect(resolvePath(el, [0, 1])).toBe(paragraph.lastChild)
    expect(resolvePath(el, [0, 1], true)).toBe(paragraph.childNodes[1])
    expect(__fictTemplatePath(el, [0, 1])).toBe(paragraph.childNodes[1])
  })

  it('preserves claimed nodes after the hydration frame ends', () => {
    const host = document.createElement('section')
    host.innerHTML = '<b>first</b><i>second</i>'
    const second = host.lastChild
    let fragment!: Node
    const stop = hydrateComponent(
      () => {
        fragment = template('<b>first</b><i>second</i>')()
        expect(__fictTemplatePath(fragment, [1])).toBe(second)
        return fragment
      },
      host,
      { strictHydration: true },
    )
    try {
      expect(__fictTemplatePath(fragment, [1])).toBe(second)
      expect(__fictTemplatePath(fragment, [2])).toBeNull()
    } finally {
      stop()
    }
  })

  it('consumes a deferred marker without retaining its skipped server node', () => {
    const host = document.createElement('div')
    host.innerHTML = '<b>server<!----></b>'
    const parent = host.firstElementChild!
    const server = parent.firstChild
    const marker = parent.lastChild!
    const retainsServer = () =>
      Object.getOwnPropertySymbols(marker).some(
        key => Object.getOwnPropertyDescriptor(marker, key)?.value === server,
      )
    const stop = hydrateComponent(
      () => {
        const el = template('<b><!----></b>')()
        expect(__fictTemplatePath(el, [0])).toBe(marker)
        return el
      },
      host,
      { strictHydration: true },
    )
    try {
      expect(retainsServer()).toBe(true)
      const release = insert(parent, () => 'client', marker)
      try {
        expect(retainsServer()).toBe(false)
        expect(parent.textContent).toBe('serverclient')
      } finally {
        release()
      }
      expect(parent.firstChild).toBe(server)
      expect(parent.textContent).toBe('server')
    } finally {
      stop()
    }
  })

  it.each([true, false])(
    'releases each child of a foreign template fragment (owned = %s)',
    owned => {
      const host = document.createElement('main')
      const marker = host.appendChild(document.createComment('end'))
      const other = document.implementation.createHTMLDocument()
      const first = other.createTextNode('a')
      const last = other.createElement('em')
      const type = () => {
        const fragment = other.createDocumentFragment()
        fragment.append(first, last)
        return fragment
      }
      const mount = () =>
        __fictInsertTemplate(host, () => ({ type, props: null }), marker, __fictCreateTemplate)
      const root = createRootContext()
      const stop = owned ? withRootContext(root, mount) : mount()
      try {
        expect(host.firstChild).toBe(first)
        expect(first.nextSibling).toBe(last)
        expect(last.nextSibling).toBe(marker)
        if (owned) destroyRoot(root)
        else stop()
        expect(host.firstChild).toBe(marker)
        expect(last.parentNode).toBeNull()
      } finally {
        stop()
        destroyRoot(root)
      }
    },
  )

  it('mounts using a moved anchor and leaves a detached anchor unattached', () => {
    const source = document.createElement('main')
    const host = document.createElement('section')
    const anchor = host.appendChild(document.createComment('anchor'))
    const root = createRootContext()
    const removed = vi.fn()
    const type = () => {
      onDestroy(removed)
      return document.createElement('button')
    }
    withRootContext(root, () => {
      __fictInsertTemplate(source, () => 'moved', anchor)
      __fictInsertTemplate(source, () => ({ type, props: null }), anchor, __fictCreateTemplate)
    })
    expect(source.childNodes).toHaveLength(0)
    expect(host.innerHTML).toBe('moved<button></button><!--anchor-->')
    anchor.remove()
    withRootContext(root, () => {
      __fictInsertTemplate(source, () => 'gone', anchor)
      __fictInsertTemplate(source, () => ({ type, props: null }), anchor, __fictCreateTemplate)
    })
    expect(anchor.parentNode).toBeNull()
    expect(source.childNodes).toHaveLength(0)
    expect(removed).not.toHaveBeenCalled()
    destroyRoot(root)
    expect(removed).toHaveBeenCalledTimes(2)
    expect(host.childNodes).toHaveLength(0)
    const read = vi.fn(() => 'late')
    withRootContext(root, () => __fictInsertTemplate(host, read, anchor))
    expect(read).not.toHaveBeenCalled()
  })

  it('owns a replacement for a missing slot and releases it even when mounting fails', () => {
    const parent = document.createElement('main')
    const missing = resolvePath(parent, [0], true)
    const root = createRootContext()
    withRootContext(root, () => {
      const release = __fictInsertTemplate(parent, () => 'fallback', missing)
      expect(parent.innerHTML).toBe('fallback<!--fict:insert-->')
      release()
      expect(parent.childNodes).toHaveLength(0)
      expect(() =>
        __fictInsertTemplate(
          parent,
          () => {
            throw new Error('rejected')
          },
          missing,
        ),
      ).toThrow('rejected')
      expect(parent.childNodes).toHaveLength(0)
      const type = () => document.createElement('span')
      __fictInsertTemplate(parent, () => ({ type, props: null }), missing, __fictCreateTemplate)
      expect(parent.innerHTML).toBe('<span></span><!--fict:insert-->')
    })
    destroyRoot(root)
    expect(parent.childNodes).toHaveLength(0)
  })

  it('keeps the component factory when a server template has no marker', () => {
    const host = document.createElement('section')
    const type = () => document.createElement('em')
    const root = createRootContext()
    __fictEnableSSR(false)
    try {
      withRootContext(root, () =>
        __fictInsertTemplate(host, () => ({ type, props: null }), null, __fictCreateTemplate),
      )
      expect(host.innerHTML).toBe(
        '<!--fict:component-start--><em></em><!--fict:component-end--><!--fict:insert-->',
      )
    } finally {
      __fictDisableSSR()
      destroyRoot(root)
    }
    expect(host.childNodes).toHaveLength(0)
  })

  it('mounts from the current values inside a cleanup and restores its snapshot', () => {
    const value = createSignal(1)
    const parent = document.createElement('main')
    const marker = parent.appendChild(document.createComment('end'))
    const root = createRootContext()
    const seen: number[] = []
    const type = () => {
      seen.push(value())
      return document.createTextNode('child')
    }
    withRootContext(root, () => {
      createEffect(() => {
        const initial = value()
        return () => {
          if (initial !== 1) return
          seen.push(value())
          __fictInsertTemplate(parent, () => ({ type, props: null }), marker, __fictCreateTemplate)
          seen.push(value())
        }
      })
    })
    batch(() => value(2))
    expect(seen).toEqual([1, 2, 1])
    expect(parent.textContent).toBe('child')
    destroyRoot(root)
    expect(Array.from(parent.childNodes)).toEqual([marker])
  })

  it('finds the content before the first marker of a kept fragment', () => {
    const last = createSignal(false)
    const count = createSignal(1)
    const host = document.createElement('main')
    const start = host.appendChild(document.createComment(''))
    const end = host.appendChild(document.createComment(''))
    const Counter = () => {
      const content = template('<!---->!', false, false, false, true)()
      insert(content as DocumentFragment, () => createElement(count()), content.firstChild!)
      return content
    }
    const root = createRootContext()
    withRootContext(root, () => {
      const kept = [
        [() => 'text'],
        [() => ({ type: Counter, props: null }), __fictCreateTemplate],
      ].map(([read, create]) => {
        const content = template('<!---->;', false, false, false, true)() as DocumentFragment
        __fictInsertTemplate(content, read as () => string, content.firstChild!, create as never)
        return content
      })
      insert(host, () => !last() && [...kept], start, createElement)
      insert(host, () => last() && [...kept], end, createElement)
    })
    try {
      for (const value of [true, false, true]) {
        batch(() => last(value))
        batch(() => count(count() + 1))
        expect(host.textContent).toBe(`text;${count()}!;`)
        expect(value ? start.previousSibling : end.previousSibling).toBe(value ? null : start)
      }
    } finally {
      destroyRoot(root)
    }
  })

  it('does not probe adjacent server text for ordinary client insertions', () => {
    const host = document.createElement('div')
    const marker = document.createComment('slot')
    host.append('prefix ', marker)
    const previous = vi.spyOn(marker, 'previousSibling', 'get')
    const message = createSignal('first')
    const stop = insert(host, message, marker)
    try {
      expect(host.textContent).toBe('prefix first')
      batch(() => message('second'))
      expect(host.textContent).toBe('prefix second')
      expect(previous).not.toHaveBeenCalled()
    } finally {
      previous.mockRestore()
      stop()
    }
    expect(host.textContent).toBe('prefix ')
    expect(host.lastChild).toBe(marker)
  })

  it('shares the attribute cache and repairs external changes for projected string props', () => {
    const button = document.createElement('button')
    const root = createRootContext()
    const version = createSignal(0)
    const write = vi.spyOn(button, 'setAttribute')
    withRootContext(root, () => {
      __fictBindStringAttribute(
        button,
        'data-name',
        () => {
          version()
          return 'a<&>'
        },
        true,
      )
    })
    setAttr(button, 'data-name', 'a<&>')
    expect(write).toHaveBeenCalledTimes(1)
    button.removeAttribute('data-name')
    batch(() => version(1))
    expect(button.getAttribute('data-name')).toBe('a<&>')
    expect(write).toHaveBeenCalledTimes(2)
    destroyRoot(root)
    button.removeAttribute('data-name')
    batch(() => version(2))
    expect(button.hasAttribute('data-name')).toBe(false)
    expect(() => __fictBindStringAttribute(button, 'bad name', () => '')).toThrow(
      /Invalid attribute/,
    )
  })

  it('mounts and disposes nested literal text, bindings and events in the child owner', () => {
    const doc = document.implementation.createHTMLDocument()
    const host = doc.createElement('section')
    const title = createSignal('first')
    const clicked = vi.fn()
    const log: string[] = []
    const make = template('<div><!----></div>')
    const leaf = template('<button><!----></button>')
    const child = (props: Record<string, unknown>) => {
      const button = leaf() as HTMLButtonElement
      __fictInsertTemplate(button, () => props.text as string, button.firstChild!)
      bindProperty(button, 'title', title, true)
      addListener(button, 'click', clicked, false)
      onDestroy(() => {
        log.push('removed')
      })
      onMount(() => {
        log.push(host.textContent!)
      })
      return button
    }
    const type = () => {
      const el = make() as Element
      __fictInsertTemplate(
        el,
        () => ({ type: child, props: { text: '<&>' } }),
        el.firstChild!,
        __fictCreateTemplate,
      )
      return el
    }
    const stop = __fictRenderTemplate(() => ({ type, props: null }), host)
    const button = host.querySelector('button')!
    expect(log).toEqual(['<&>'])
    expect(button.ownerDocument).toBe(doc)
    batch(() => title('second'))
    expect(button.title).toBe('second')
    button.click()
    expect(clicked).toHaveBeenCalledTimes(1)
    stop()
    button.click()
    expect(clicked).toHaveBeenCalledTimes(1)
    batch(() => title('late'))
    expect(button.title).toBe('second')
    expect(button.textContent).toBe('')
    expect(log).toEqual(['<&>', 'removed'])
    expect(getCurrentRoot()).toBeUndefined()
  })

  it.each([false, true])(
    'rolls back a cloned slot if synchronizing its select fails (component = %s)',
    component => {
      const root = createRootContext()
      const select = document.createElement('select')
      const option = select.appendChild(document.createElement('option'))
      const marker = option.appendChild(document.createComment('slot'))
      const failure = new Error('select synchronization')
      // Reject the original node so insertion has to retry with a clone.
      vi.spyOn(option, 'insertBefore').mockImplementationOnce(() => {
        throw new Error('adoption rejected')
      })
      const sync = vi.fn().mockImplementationOnce(() => {
        expect(option.textContent).toBe('chosen')
        throw failure
      })
      registerSelectValueSetter(select, sync)
      expect(() =>
        withRootContext(root, () => {
          if (component) {
            __fictInsertTemplate(
              option,
              () => ({ type: () => document.createTextNode('chosen'), props: null }),
              marker,
              __fictCreateTemplate,
            )
          } else {
            __fictInsertTemplate(option, () => 'chosen', marker)
          }
        }),
      ).toThrow(failure)
      expect(Array.from(option.childNodes)).toEqual([marker])
      expect(sync).toHaveBeenCalledTimes(2)
      destroyRoot(root)
      expect(getCurrentRoot()).toBeUndefined()
    },
  )

  it('removes a rejected clone and reports the original insertion failure', () => {
    const parent = document.createElement('div')
    const marker = parent.appendChild(document.createComment('slot'))
    const root = createRootContext()
    const failure = new Error('original rejected')
    const insert = parent.insertBefore.bind(parent)
    const attempts: Node[] = []
    parent.insertBefore = (node, anchor) => {
      attempts.push(node)
      if (attempts.length === 1) throw failure
      insert(node, anchor)
      throw new Error('clone rejected after insertion')
    }
    try {
      expect(() =>
        withRootContext(root, () => __fictInsertTemplate(parent, () => 'hello', marker)),
      ).toThrow(failure)
      expect(attempts).toHaveLength(2)
      expect(attempts[1]).not.toBe(attempts[0])
      expect(attempts[1]?.parentNode).toBeNull()
      expect(Array.from(parent.childNodes)).toEqual([marker])
    } finally {
      destroyRoot(root)
    }
  })

  it('routes creation failures to the parent and rolls back the rejected child', () => {
    const parent = document.createElement('div')
    const root = createRootContext()
    const marker = parent.appendChild(document.createComment('slot'))
    const failure = new Error('create')
    const cleanup = vi.fn()
    const boundary = vi.fn()
    const child = () => {
      onDestroy(cleanup)
      throw failure
    }
    withRootContext(root, () => {
      registerErrorHandler(boundary)
      __fictInsertTemplate(
        parent,
        () => ({ type: child, props: null }),
        marker,
        __fictCreateTemplate,
      )
      expect(getCurrentRoot()).toBe(root)
    })
    expect(boundary).toHaveBeenCalledWith(failure, { source: 'renderChild' })
    expect(cleanup).toHaveBeenCalledTimes(1)
    expect(parent.childNodes).toHaveLength(1)
    destroyRoot(root)
    expect(cleanup).toHaveBeenCalledTimes(1)
  })

  it.each([false, true])(
    'removes every node after a host throws following insertion (text = %s)',
    text => {
      const parent = document.createElement('div')
      const root = createRootContext()
      const marker = parent.appendChild(document.createComment('slot'))
      const failure = new Error('insert')
      const insert = parent.insertBefore.bind(parent)
      parent.insertBefore = (node, anchor) => {
        insert(node, anchor)
        throw failure
      }
      expect(() =>
        withRootContext(root, () => {
          if (text) __fictInsertTemplate(parent, () => '', marker)
          else
            __fictInsertTemplate(
              parent,
              () => ({ type: template('<b></b><i></i>', false, false, false, true), props: null }),
              marker,
              __fictCreateTemplate,
            )
        }),
      ).toThrow(failure)
      expect(Array.from(parent.childNodes)).toEqual([marker])
      expect(getCurrentRoot()).toBeUndefined()
      destroyRoot(root)
    },
  )

  it.each([
    ['', 'node_missing'],
    ['other', 'text_mismatch'],
    ['<i>unexpected</i>', 'node_type_mismatch'],
  ])('claims and repairs the literal text range for %j', (server, code) => {
    const make = template('<b><!----></b>')
    const view = () => {
      const el = make() as Element
      const marker = __fictTemplatePath(el, [0])
      expect(marker).toBe(resolvePath(el, [0], true))
      __fictInsertTemplate(el, () => 'client', marker!)
      return el
    }
    for (const strictHydration of [true, false]) {
      const host = document.createElement('div')
      host.innerHTML = '<b>' + server + '<!----></b>'
      const issues: string[] = []
      const hydrate = () =>
        hydrateComponent(view, host, {
          strictHydration,
          onHydrationIssue: issue => issues.push(issue.code),
        })
      if (strictHydration) {
        expect(hydrate).toThrow(/hydration/i)
      } else {
        const stop = hydrate()
        expect(host.innerHTML).toBe('<b>client<!----></b>')
        stop()
      }
      expect(issues).toEqual([code])
      expect(getCurrentRoot()).toBeUndefined()
    }
  })

  it('retains server ranges and strictly claims literal text and child templates', () => {
    const host = document.createElement('div')
    const outer = template('<div><!----></div>')
    const inner = template('<b><!----></b>')
    const child = () => {
      const el = inner() as Element
      __fictInsertTemplate(el, () => 'server', resolvePath(el, [0], true)!)
      return el
    }
    const type = () => {
      const el = outer() as Element
      __fictInsertTemplate(
        el,
        () => ({ type: child, props: null }),
        resolvePath(el, [0], true)!,
        __fictCreateTemplate,
      )
      return el
    }
    __fictEnableSSR(false)
    let cleanup: () => void
    try {
      cleanup = __fictRenderTemplate(() => ({ type, props: null }), host)
    } finally {
      __fictDisableSSR()
    }
    const markup = host.innerHTML
    cleanup()
    host.innerHTML = markup
    const before = host.querySelector('b')
    const text = before?.firstChild
    expect(text?.textContent).toBe('server')
    const stop = hydrateComponent(() => __fictCreateTemplate({ type, props: null }), host, {
      strictHydration: true,
    })
    expect(host.querySelector('b')).toBe(before)
    expect(before?.firstChild).toBe(text)
    expect(host.textContent).toBe('server')
    stop()
  })
})
