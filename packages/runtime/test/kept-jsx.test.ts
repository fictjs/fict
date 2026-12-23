import { afterEach, describe, expect, it } from 'vitest'

import { createSignal, reactive } from '../src/advanced'
import {
  batch,
  createContext,
  createElement,
  ErrorBoundary,
  hydrate,
  render,
  Suspense,
  type FictNode,
} from '../src/index'
import {
  __fictDisableSSR,
  __fictEnableSSR,
  createConditional,
  insert,
  template,
} from '../src/internal'

// Setup keeps these values and gives them to the page again, as compiled JSX constants do.
const fragment = (html: string) => template(html, false, false, false, true)()
const keyed = (key: number) => ({ type: 'i', props: { children: key }, key })

let stop: (() => void) | undefined
const markup = (host: Element) => host.innerHTML.replace(/<!--.*?-->/g, '')

function mount(setup: () => FictNode): () => string {
  const host = document.createElement('div')
  stop = render(setup, host)
  return () => markup(host)
}

/** A page with two places: `first`, a line, and `second`. */
function mountPlaces(setup: () => { first: () => FictNode; second: () => FictNode }) {
  return mount(() => {
    const { first, second } = setup()
    const root = template('<main><!----><hr><!----></main>')()
    const [start, , end] = Array.from(root.childNodes)
    insert(root as Element, first, start!, createElement)
    insert(root as Element, second, end!, createElement)
    return root
  })
}

const kinds: [string, () => Node, string][] = [
  ['an element', () => template('<b>x</b>')(), '<b>x</b>'],
  ['a fragment', () => fragment('a<b>x</b>c'), 'a<b>x</b>c'],
]

describe('JSX that setup keeps', () => {
  afterEach(() => {
    stop?.()
    stop = undefined
  })

  it.each(kinds)('stays when a neighbor of %s changes', (_, create, html) => {
    const count = createSignal(1)
    const page = mount(() => {
      const kept = create()
      const root = template('<main><!----></main>')()
      insert(root as Element, () => [count(), kept], root.firstChild!, createElement)
      return root
    })
    expect(page()).toBe(`<main>1${html}</main>`)
    for (const next of [2, 3]) {
      batch(() => count(next))
      expect(page()).toBe(`<main>${next}${html}</main>`)
    }
  })

  it.each(kinds)('stays when a keyed neighbor of %s changes', (_, create, html) => {
    const keys = createSignal([1, 2])
    const visible = createSignal(true)
    const page = mount(() => {
      const kept = create()
      const root = template('<main><!----></main>')()
      const items = () => [visible() && kept, ...keys().map(keyed)]
      insert(root as Element, items, root.firstChild!, createElement)
      return root
    })
    for (const next of [[2, 1], [3], [], [1, 2]]) {
      batch(() => keys(next))
      const items = next.map(key => `<i>${key}</i>`).join('')
      expect(page()).toBe(`<main>${html}${items}</main>`)
      batch(() => visible(false))
      expect(page()).toBe(`<main>${items}</main>`)
      batch(() => visible(true))
      expect(page()).toBe(`<main>${html}${items}</main>`)
    }
  })

  const wrappers: [string, (kept: Node) => FictNode, (html: string) => string][] = [
    ['alone', kept => kept, html => html],
    ['in an array', kept => ['-', kept], html => `-${html}`],
    ['in an element', kept => ({ type: 'u', props: { children: kept } }), html => `<u>${html}</u>`],
    ['with keyed items', kept => [kept, keyed(1)], html => `${html}<i>1</i>`],
  ]
  it.each(kinds.flatMap(kind => wrappers.map(wrapper => [kind[0], wrapper[0], kind, wrapper])))(
    'can move %s %s between two places of a parent',
    (_, __, [, create, html], [, wrap, wrapped]) => {
      const last = createSignal(false)
      const swap = createSignal(false)
      const page = mountPlaces(() => {
        const kept = create()
        return {
          first: () => !last() && (swap() ? kept : wrap(kept)),
          second: () => last() && (swap() ? wrap(kept) : kept),
        }
      })
      for (const swapped of [false, true]) {
        batch(() => swap(swapped))
        for (const value of [false, true, false, true]) {
          batch(() => last(value))
          const content = value === swapped ? wrapped(html) : html
          expect(page()).toBe(`<main>${value ? `<hr>${content}` : `${content}<hr>`}</main>`)
        }
      }
    },
  )

  it.each(kinds)('can leave a keyed list with %s for another place', (_, create, html) => {
    const last = createSignal(true)
    const page = mountPlaces(() => {
      const kept = create()
      return { first: () => !last() && kept, second: () => [last() && kept, keyed(1)] }
    })
    for (const value of [false, true, false]) {
      batch(() => last(value))
      const content = value ? `<hr>${html}<i>1</i>` : `${html}<hr><i>1</i>`
      expect(page()).toBe(`<main>${content}</main>`)
    }
  })

  it.each(kinds)('can show %s in both branches of a condition', (_, create, html) => {
    const loading = createSignal(true)
    const page = mount(() => {
      const kept = create()
      const branch = (tag: string) => () => {
        const root = template(`<${tag}><!----></${tag}>`)()
        insert(root as Element, () => kept, root.firstChild!, createElement)
        return root
      }
      return createConditional(loading, branch('p'), createElement, branch('section'))
    })
    expect(page()).toBe(`<p>${html}</p>`)
    for (const [value, tag] of [
      [false, 'section'],
      [true, 'p'],
    ] as const) {
      batch(() => loading(value))
      expect(page()).toBe(`<${tag}>${html}</${tag}>`)
    }
  })

  it('is updated while no place shows it', () => {
    const count = createSignal(1)
    const visible = createSignal(true)
    const page = mount(() => {
      const kept = fragment('<!----> of 3')
      insert(kept as DocumentFragment, () => [keyed(count())], kept.firstChild!, createElement)
      const root = template('<main><!----></main>')()
      insert(root as Element, () => visible() && kept, root.firstChild!, createElement)
      return root
    })
    expect(page()).toBe('<main><i>1</i> of 3</main>')
    batch(() => visible(false))
    expect(page()).toBe('<main></main>')
    batch(() => count(2))
    batch(() => visible(true))
    expect(page()).toBe('<main><i>2</i> of 3</main>')
  })

  it('takes the current nodes of a fragment along', () => {
    const count = createSignal(0)
    const last = createSignal(false)
    const Context = createContext(0)
    const page = mountPlaces(() => {
      const items = () => Array.from({ length: count() }, (_, index) => createElement(index))
      const inner = fragment('<!---->!')
      insert(inner as DocumentFragment, items, inner.firstChild!, createElement)
      const kept = fragment('<!----><!---->?')
      const props = {
        value: 1,
        get children() {
          return items()
        },
      }
      const [start, end] = Array.from(kept.childNodes)
      insert(
        kept as DocumentFragment,
        () => ({ type: Context.Provider, props }),
        start!,
        createElement,
      )
      insert(kept as DocumentFragment, () => inner, end!, createElement)
      return { first: () => !last() && kept, second: () => last() && kept }
    })
    for (const [length, text] of [
      [2, '0101!?'],
      [0, '!?'],
      [3, '012012!?'],
    ] as const) {
      batch(() => count(length))
      expect(page()).toBe(`<main>${text}<hr></main>`)
      batch(() => last(true))
      expect(page()).toBe(`<main><hr>${text}</main>`)
      batch(() => last(false))
      expect(page()).toBe(`<main>${text}<hr></main>`)
    }
  })

  const owners: [string, (read: () => FictNode) => FictNode][] = [
    [
      'component',
      read => {
        const Component = () => {
          const content = fragment('<!----><i></i>')
          insert(content as DocumentFragment, read, content.firstChild!, createElement)
          return content
        }
        return { type: Component, props: {} }
      },
    ],
    [
      'boundary',
      read => ({
        type: ErrorBoundary,
        props: { fallback: null, children: [reactive(read), { type: 'i', props: {} }] },
      }),
    ],
  ]
  it.each(kinds.flatMap(kind => owners.map(owner => [kind[0], owner[0], kind, owner])))(
    'keeps %s when the %s that showed it is removed later',
    (_, __, [, create, html], [, own]) => {
      const moved = createSignal(false)
      const removed = createSignal(false)
      const page = mountPlaces(() => {
        const kept = create()
        const owner = own(() => !moved() && kept)
        return { first: () => !removed() && owner, second: () => moved() && kept }
      })
      expect(page()).toBe(`<main>${html}<i></i><hr></main>`)
      batch(() => moved(true))
      expect(page()).toBe(`<main><i></i><hr>${html}</main>`)
      batch(() => removed(true))
      expect(page()).toBe(`<main><hr>${html}</main>`)
    },
  )

  it('does not collect the nodes of a component that is gone', () => {
    const visible = createSignal(true)
    const content = fragment('a<b>x</b>')
    const nodes = Array.from(content.childNodes)
    const Component = () => {
      const own = fragment('<i></i><u></u>')
      nodes.push(...Array.from(own.childNodes))
      return own
    }
    const page = mountPlaces(() => ({
      first: () => visible() && { type: Component, props: {} },
      second: () => null,
    }))
    expect(page()).toBe('<main><i></i><u></u><hr></main>')
    batch(() => visible(false))
    expect(page()).toBe('<main><hr></main>')
    expect(nodes.slice(2).map(node => node.parentNode)).toEqual([null, null])
  })

  it.each([
    ['ErrorBoundary', ErrorBoundary],
    ['Suspense', Suspense],
  ])('leaves hydrated nodes to the bindings in %s', (_, type) => {
    const count = createSignal(1)
    const children = [reactive(() => count()), '/', reactive(() => keyed(count()))]
    const app = () => ({ type, props: { fallback: 'fallback', children } }) as FictNode
    const host = document.createElement('div')
    __fictEnableSSR(false)
    try {
      const release = render(app, host)
      const html = host.innerHTML
      release()
      host.innerHTML = html
    } finally {
      __fictDisableSSR()
    }
    stop = hydrate(app, host, { strictHydration: true })
    for (const next of [2, 3]) {
      batch(() => count(next))
      expect(markup(host)).toBe(`${next}/<i>${next}</i>`)
    }
  })

  it('moves between places at the top of a shadow root', () => {
    const last = createSignal(false)
    const host = document.createElement('div')
    const shadow = host.attachShadow({ mode: 'open' })
    const markers = [document.createComment(''), document.createComment('')] as const
    shadow.append(...markers)
    const kept = template('<b>x</b>')()
    const stops = [
      insert(shadow, () => !last() && kept, markers[0], createElement),
      insert(shadow, () => last() && kept, markers[1], createElement),
    ]
    for (const value of [true, false, true]) {
      batch(() => last(value))
      expect(kept.nextSibling).toBe(markers[value ? 1 : 0])
    }
    for (const dispose of stops) dispose()
    expect(shadow.childNodes.length).toBe(2)
  })
})
