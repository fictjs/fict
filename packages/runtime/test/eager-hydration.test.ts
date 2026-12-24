import { afterEach, describe, expect, it, vi } from 'vitest'

import { hydrate, render, onCleanup, Suspense, ErrorBoundary, Fragment } from '../src/index'
import { reactive, createSignal } from '../src/advanced'
import {
  __fictDisableSSR,
  __fictElementNamespaceMatches,
  __fictEnableSSR,
  createElement,
  insert,
  resolvePath,
  template,
} from '../src/internal'
import { flush } from '../src/signal'
import type { FictNode } from '../src/types'

const disposers: (() => void)[] = []
afterEach(() => {
  for (const stop of disposers.splice(0).reverse()) stop()
  document.body.replaceChildren()
  vi.restoreAllMocks()
})
const container = (html: string) => {
  const root = document.createElement('div')
  root.innerHTML = html
  document.body.append(root)
  return root
}
const view = (text: string): FictNode => ({ type: 'b', props: { children: text } })
const serverHTML = (app: () => FictNode) => {
  const root = document.createElement('div')
  __fictEnableSSR(false)
  try {
    const stop = render(app, root)
    const html = root.innerHTML
    stop()
    return html
  } finally {
    __fictDisableSSR()
  }
}

describe('public eager hydration ownership', () => {
  it.each(['title', 'textarea', 'style', 'script'])(
    'hydrates and updates reactive text in <%s> without markers',
    tag => {
      const root = container('<' + tag + '>A0B</' + tag + '>')
      const n = createSignal(0)
      disposers.push(
        hydrate(() => ({ type: tag, props: { children: ['A', reactive(() => n()), 'B'] } }), root, {
          strictHydration: true,
        }),
      )
      n(1)
      flush()
      expect(root.firstChild?.textContent).toBe('A1B')
      expect(Array.from(root.firstChild!.childNodes, node => node.nodeType)).toEqual([3])
    },
  )

  it('claims server children owned by textarea values and textContent', () => {
    const root = container('<textarea>draft</textarea><div>text</div>')
    const textarea = root.firstChild
    disposers.push(
      hydrate(
        () => [
          { type: 'textarea', props: { value: 'draft' } },
          { type: 'div', props: { textContent: 'text' } },
        ],
        root,
        { strictHydration: true },
      ),
    )
    expect(root.firstChild).toBe(textarea)
    expect(root.lastChild?.textContent).toBe('text')
  })

  it('materializes omitted empty text without consuming adjacent elements or text', () => {
    const root = container('<b>end</b>tail')
    const first = root.firstChild
    const tail = root.lastChild
    const issues: string[] = []
    disposers.push(
      hydrate(
        () => ['', { type: 'b', props: { children: ['', 'end', ''] } }, '', 'tail', ''],
        root,
        {
          strictHydration: true,
          onHydrationIssue: issue => issues.push(issue.code),
        },
      ),
    )
    expect(root.querySelector('b')).toBe(first)
    expect(root.textContent).toBe('endtail')
    expect(root.contains(tail)).toBe(true)
    expect(issues).toEqual([])
  })

  it.each([false, true])(
    'keeps fragment DOM connected and preserves user input (VNode fragment=%s)',
    vnode => {
      let connections = 0,
        disconnections = 0
      const name = vnode ? 'fict-owned-fragment' : 'fict-owned-array'
      customElements.define(
        name,
        class extends HTMLElement {
          connectedCallback() {
            connections++
          }
          disconnectedCallback() {
            disconnections++
          }
        },
      )
      const root = container(`<${name}></${name}><input>`)
      const element = root.firstChild,
        input = root.querySelector('input')!
      input.value = 'user edit'
      input.focus()
      input.setSelectionRange(2, 5)
      const children: FictNode[] = [
        { type: name, props: {} },
        { type: 'input', props: {} },
      ]
      disposers.push(
        hydrate(() => (vnode ? { type: Fragment, props: { children } } : children), root, {
          strictHydration: true,
        }),
      )
      expect(root.firstChild).toBe(element)
      expect(root.lastChild).toBe(input)
      expect(document.activeElement).toBe(input)
      expect(input.value).toBe('user edit')
      expect([input.selectionStart, input.selectionEnd]).toEqual([2, 5])
      expect([connections, disconnections]).toEqual([1, 0])
    },
  )
  it('unmounts its graph while retaining a replacement installed by cleanup', () => {
    const root = container('<b>server</b>')
    function App() {
      onCleanup(() => {
        disposers.push(render(() => view('replacement'), root))
      })
      return view('server')
    }
    const stop = hydrate(() => ({ type: App, props: {} }), root, { strictHydration: true })
    disposers.push(stop)
    stop()
    expect(root.textContent).toBe('replacement')
    stop()
    expect(root.textContent).toBe('replacement')
  })

  it("does not inherit another root's strict mode or issue handler during reentrant hydration", () => {
    vi.spyOn(console, 'warn').mockImplementation(() => {})
    const root = container('<b>server</b>'),
      other = container('<b>other</b>')
    const issues: string[] = []
    expect(() =>
      hydrate(() => view('client'), root, {
        strictHydration: true,
        onHydrationIssue: issue => {
          issues.push(issue.code)
          disposers.push(hydrate(() => view('independent'), other))
        },
      }),
    ).toThrow(/text content does not match/)
    expect(issues).toEqual(['text_mismatch'])
    expect(other.textContent).toBe('independent')
  })

  it('does not treat strict hydration failure as an application error fallback', () => {
    const root = container(
      '<!--fict:error-boundary-start--><i>server</i><!--fict:error-boundary-->',
    )
    const fallback = vi.fn(() => view('fallback'))
    expect(() =>
      hydrate(
        () => ({ type: ErrorBoundary, props: { fallback, children: view('client') } }),
        root,
        {
          strictHydration: true,
          onHydrationIssue: () => {},
        },
      ),
    ).toThrow(/does not match/)
    expect(fallback).not.toHaveBeenCalled()
  })

  it.each([
    { name: 'Suspense', Boundary: Suspense },
    { name: 'ErrorBoundary', Boundary: ErrorBoundary },
  ])('checks the entire claimed range for an empty $name view', ({ Boundary }) => {
    const suspense = Boundary === Suspense
    const markers = suspense
      ? ['fict:suspense-start', 'fict:suspense-end']
      : ['fict:error-boundary-start', 'fict:error-boundary']
    const root = container(`<!--${markers[0]}--><b>unexpected</b><!--${markers[1]}-->`)
    expect(() =>
      hydrate(() => ({ type: Boundary, props: { fallback: null, children: null } }), root, {
        strictHydration: true,
        onHydrationIssue: () => {},
      }),
    ).toThrow(/extra server-rendered nodes/)
  })

  it('repairs a malformed reactive child range in place without losing following siblings', () => {
    const root = container('<div><!--fict:child-start-->old<!--fict:child:bad--></div><p>tail</p>')
    const tail = root.lastChild
    const issues: string[] = []
    const value = createSignal('current')
    const stop = hydrate(
      () => [
        { type: 'div', props: { children: reactive(() => value()) } },
        { type: 'p', props: { children: 'tail' } },
      ],
      root,
      { onHydrationIssue: issue => issues.push(issue.code) },
    )
    disposers.push(stop)
    expect(root.firstElementChild?.textContent).toBe('current')
    expect(root.lastChild).toBe(tail)
    expect(issues).toEqual(['node_type_mismatch'])
    value('updated')
    flush()
    expect(root.firstElementChild?.textContent).toBe('updated')
  })

  it('repairs a missing reactive child range in an array in place', () => {
    const root = container('<p>tail</p>')
    const issues: string[] = []
    const value = createSignal('current')
    disposers.push(
      hydrate(() => [reactive(() => value()), { type: 'p', props: { children: 'tail' } }], root, {
        onHydrationIssue: issue => issues.push(issue.code),
      }),
    )
    expect(root.textContent).toBe('currenttail')
    expect(issues[0]).toBe('node_type_mismatch')
    value('updated')
    flush()
    expect(root.textContent).toBe('updatedtail')
  })
})

describe('hydration of an ErrorBoundary whose content fails', () => {
  let fails = false
  const Content = () => {
    if (fails) throw new Error('failed')
    return view('content')
  }
  const app = (fallback: unknown) => () => [
    { type: ErrorBoundary, props: { fallback, children: ['a', { type: Content, props: {} }] } },
    { type: 'i', props: { children: 'tail' } },
  ]

  it.each([
    ['the server', true, false, 'acontent'],
    ['the client', false, true, 'fallback'],
    ['the server and the client', true, true, 'fallback'],
  ])('shows the result of the client when it fails on %s', (_, server, client, text) => {
    for (const fallback of ['fallback', view('fallback'), () => view('fallback')]) {
      const page = app(fallback) as () => FictNode
      fails = server
      const root = container(serverHTML(page))
      const tail = root.querySelector('i')
      const bold = root.querySelector('b')
      fails = client
      disposers.push(hydrate(page, root, { strictHydration: true }))
      expect(root.textContent).toBe(`${text}tail`)
      expect(root.querySelector('i')).toBe(tail)
      if (server === client) expect(root.querySelector('b')).toBe(bold)
    }
  })

  it('removes the hydrated fallback when the boundary resets', () => {
    let reset!: () => void
    const page = app((_: unknown, again: () => void) => {
      reset = again
      return view('fallback')
    }) as () => FictNode
    fails = true
    const root = container(serverHTML(page))
    disposers.push(hydrate(page, root, { strictHydration: true }))
    fails = false
    reset()
    flush()
    expect(root.textContent).toBe('acontenttail')
    expect(root.innerHTML).not.toContain('fict:failed')
  })
})

describe('hydration of compiled fragments', () => {
  // <main>a<Part/>b{n}</main> with Part = <>{n}<b>{n}</b>c</>
  const page = template('<main>a<!---->b<!----></main>')
  const part = template('<!----><b><!----></b>c', undefined, undefined, undefined, true)
  const n = createSignal(1)
  const Part = () => {
    const root = part() as ParentNode & Node
    const first = resolvePath(root, [0], true)!
    const parent = resolvePath(root, [1], true) as ParentNode & Node
    const second = resolvePath(root, [1, 0], true)!
    insert(root, () => n(), first, createElement)
    insert(parent, () => n(), second, createElement)
    return root
  }
  const App = () => {
    const root = page() as ParentNode & Node
    const main = root as ParentNode & Node
    const first = resolvePath(root, [1], true)!
    const second = resolvePath(root, [3], true)!
    insert(main, () => ({ type: Part, props: {} }), first, createElement)
    insert(main, () => n(), second, createElement)
    return root
  }
  const app = () => createElement({ type: App, props: {} })
  const pageHTML = () => {
    n(1)
    return serverHTML(app)
  }

  it('claims the server nodes of a fragment as one range between its siblings', () => {
    const html = pageHTML()
    expect(pageHTML()).toBe(html)
    expect(html).toContain('<!--fict:slot:start-->1<!----><b>1<!----></b>c<!--fict:slot:end-->')
    const root = container(html)
    const [main, bold] = Array.from(root.querySelectorAll('*'))
    disposers.push(hydrate(app, root, { strictHydration: true }))
    for (const value of [2, 1]) {
      n(value)
      flush()
      expect(main!.textContent).toBe(`a${value}${value}cb${value}`)
      expect(Array.from(root.querySelectorAll('*'))).toEqual([main, bold])
    }
  })

  it.each([
    ['another element', (html: string) => html.replace(/<b>(.*?)<\/b>/, '<i>$1</i>')],
    ['a missing element', (html: string) => html.replace(/<b>.*?<\/b>/, '')],
    ['an additional element', (html: string) => html.replace('</b>c', '</b><i>x</i>c')],
  ])('replaces only a fragment whose server nodes contain %s', (_, damage) => {
    const html = damage(pageHTML())
    const strict = container(html)
    expect(() => hydrate(app, strict, { strictHydration: true })).toThrow(
      'do not match the expected template fragment',
    )
    vi.spyOn(console, 'warn').mockImplementation(() => {})
    const root = container(html)
    const main = root.querySelector('main')!
    const issues: string[] = []
    disposers.push(hydrate(app, root, { onHydrationIssue: issue => issues.push(issue.code) }))
    expect(issues).toEqual(['node_type_mismatch'])
    for (const value of [1, 2]) {
      n(value)
      flush()
      expect(main.textContent).toBe(`a${value}${value}cb${value}`)
    }
    expect(root.querySelector('main')).toBe(main)
    expect(root.querySelector('i')).toBeNull()
  })
})

describe('hydration of JSX from a function whose callers are not known', () => {
  const page = template('<main>[<!---->]</main>')
  const part = template('<b><!----></b>')
  const n = createSignal(1)
  // What the compiler emits for `export const mark = text => <b>{text}</b>`.
  const mark = (text: FictNode): FictNode => {
    if (!__fictElementNamespaceMatches('b', 'html', null)) return view(text as string)
    const root = part() as ParentNode & Node
    insert(root, () => text, resolvePath(root, [0], true)!, createElement)
    return root
  }
  const inPage = (read: () => FictNode) => () => {
    const App = () => {
      const root = page() as ParentNode & Node
      insert(root, read, resolvePath(root, [1], true)!, createElement)
      return root
    }
    return createElement({ type: App, props: {} })
  }

  it.each<[string, () => FictNode]>([
    ['after text', () => ['a', mark('b'), 'c'].slice(0, n() + 2)],
    ['in reverse order', () => [mark('a'), mark('b'), mark('c')].reverse().slice(0, n() + 2)],
    [
      'of another function',
      () => (({ first, last }) => [last, first])({ first: mark('a'), last: mark(String(n())) }),
    ],
  ])('claims the nodes %s where they are inserted', (_, read) => {
    n(1)
    const app = inPage(read)
    const root = container(serverHTML(app))
    const server = Array.from(root.querySelectorAll('*'))
    disposers.push(hydrate(app, root, { strictHydration: true }))
    expect(Array.from(root.querySelectorAll('*'))).toEqual(server)
    for (const value of [1, 0, 1]) {
      n(value)
      flush()
      const fresh = document.createElement('div')
      const stop = render(app, fresh)
      expect(root.textContent).toBe(fresh.textContent)
      expect(root.querySelectorAll('b')).toHaveLength(fresh.querySelectorAll('b').length)
      stop()
    }
  })

  it('claims the root of a page at once, like the server renders it', () => {
    const app = () => mark('a')
    const root = container(serverHTML(app))
    const element = root.firstChild
    let value: FictNode
    disposers.push(hydrate(() => (value = app()), root, { strictHydration: true }))
    expect(value).toBe(element)
    expect(root.firstChild).toBe(element)
    expect(root.textContent).toBe('a')
  })
})

describe('hydration of server content that does not fit', () => {
  const page = template('<main><p>a<!----></p><i><!----></i></main>')
  const n = createSignal(1)
  const Page = () => {
    const root = page() as ParentNode & Node
    const text = resolvePath(root, [0], true) as ParentNode & Node
    const footer = resolvePath(root, [1], true) as ParentNode & Node
    const first = resolvePath(root, [0, 1], true)!
    const second = resolvePath(root, [1, 0], true)!
    insert(text, () => view(String(n())), first, createElement)
    insert(footer, () => n(), second, createElement)
    return root
  }
  const pages: Record<string, () => FictNode> = {
    template: () => ({ type: Page, props: {} }),
    element: () => ({
      type: 'main',
      props: {
        children: [
          { type: 'p', props: { children: ['a', reactive(() => view(String(n())))] } },
          { type: 'i', props: { children: reactive(() => n()) } },
        ],
      },
    }),
  }
  const damages: Record<string, (html: string) => string> = {
    'without comments': html => html.replace(/<!--.*?-->/g, ''),
    'without the comments of one element': html =>
      html.replace(/<i>.*<\/i>/, part => part.replace(/<!--.*?-->/g, '')),
    'without an element': html => html.replace(/<i>.*<\/i>/, ''),
    'without the content of an element': html => html.replace(/<i>.*<\/i>/, '<i></i>'),
    'with an additional element': html => html.replace('<i>', '<i><s>x</s>'),
    'with a marker of a moved element': html => html.replace('</main>', '1<!----></main>'),
    'with other elements': html => html.replace(/<(\/?)i>/g, '<$1em>'),
  }
  it.each(
    Object.keys(pages).flatMap(kind =>
      Object.keys(damages).map(damage => [kind, damage] as [string, string]),
    ),
  )('rebuilds a page (%s) %s', (kind, damage) => {
    const app = pages[kind]!
    n(1)
    const html = damages[damage]!(serverHTML(app))
    expect(() => hydrate(app, container(html), { strictHydration: true })).toThrow(
      '[fict/hydration]',
    )
    vi.spyOn(console, 'warn').mockImplementation(() => {})
    const root = container(html)
    const onHydrationIssue = vi.fn()
    disposers.push(hydrate(app, root, { onHydrationIssue }))
    expect(onHydrationIssue).toHaveBeenCalled()
    for (const value of [1, 2]) {
      n(value)
      flush()
      expect(root.textContent).toBe(`a${value}${value}`)
      expect(root.querySelectorAll('s,em')).toHaveLength(0)
    }
  })

  it('keeps an element to which a browser extension added another one', () => {
    n(1)
    const app = pages.template!
    const root = container(serverHTML(app).replace('</p>', '</p><grammar-check></grammar-check>'))
    const server = Array.from(root.querySelectorAll('*'))
    disposers.push(hydrate(app, root, { strictHydration: true }))
    n(2)
    flush()
    expect(root.textContent).toBe('a22')
    expect(server.filter(node => !root.contains(node)).map(node => node.localName)).toEqual(['b'])
  })
})
