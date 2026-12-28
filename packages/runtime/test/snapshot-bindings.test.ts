import { describe, expect, it, vi } from 'vitest'

import { createSignal } from '../src/advanced'
import { setClass } from '../src/binding'
import { cleanupGaps, type CleanupList } from '../src/cleanup-list'
import { createRoot, batch } from '../src/index'
import {
  __fictDelegateEvent,
  __fictRowEvent,
  __fictRowClass,
  __fictRowStringClass,
  __fictRowText,
  __fictTemplateEvent,
  addEventListener,
  bindClass,
} from '../src/internal'
import { getCurrentRoot, registerErrorHandler } from '../src/lifecycle'

describe('shared snapshot readers', () => {
  it('shares string class state with class maps and repairs external changes', () => {
    const version = createSignal(0)
    const html = document.createElement('span')
    const svg = document.createElementNS('http://www.w3.org/2000/svg', 'g')
    const root = createRoot(() => {
      for (const node of [html, svg]) {
        __fictRowStringClass(node, label => (version() < 2 ? label : ''), 'active')
      }
    })
    try {
      for (const node of [html, svg]) {
        expect(node.getAttribute('class')).toBe('active')
        setClass(node, { other: true })
        expect(node.getAttribute('class')).toBe('other')
      }
      batch(() => version(1))
      for (const node of [html, svg]) {
        expect(node.getAttribute('class')).toBe('active')
        node.removeAttribute('class')
      }
      batch(() => version(0))
      for (const node of [html, svg]) expect(node.getAttribute('class')).toBe('active')
      batch(() => version(2))
      for (const node of [html, svg]) expect(node.getAttribute('class')).toBe('')
    } finally {
      root.dispose()
    }
    batch(() => version(0))
    for (const node of [html, svg]) expect(node.getAttribute('class')).toBe('')
  })

  it('owns subscriptions and DOM caches independently for each row', () => {
    const signals = [createSignal('one'), createSignal('two')]
    const read = (index: number) => signals[index]!()
    const rows = signals.map((_, index) =>
      createRoot(() => {
        const el = document.createElement('button')
        __fictRowClass(el, read, index)
        __fictRowText(el, read, index)
        return el
      }),
    )
    const contents = () => rows.map(({ value }) => [value.className, value.textContent])
    expect(contents()).toEqual([
      ['one', 'one'],
      ['two', 'two'],
    ])
    rows[0]!.dispose()
    batch(() => {
      signals[0]!('old')
      signals[1]!('updated')
    })
    expect(contents()).toEqual([
      ['one', 'one'],
      ['updated', 'updated'],
    ])
    rows[1]!.dispose()
    expect(getCurrentRoot()).toBeUndefined()
  })

  it('moves the first dependency across other sources and other subscribers', () => {
    const first = createSignal('left')
    const second = createSignal('right')
    const order = createSignal(0)
    let reverse = false
    let include = true
    const own = (read: () => string) =>
      createRoot(() => {
        const el = document.createElement('span')
        __fictRowText(el, read, null)
        return el
      })
    const seen: string[] = []
    const a = own(() => {
      // The first source starts with a single subscriber. Rotate it behind
      // the other sources, drop it altogether, and subscribe again later.
      const value = reverse
        ? second() + order() + (include ? first() : '')
        : first() + order() + second()
      seen.push(value)
      return value
    })
    const b = own(() => first())
    const c = own(() => first())
    reverse = true
    batch(() => order(1))
    b.dispose()
    include = false
    batch(() => order(2))
    batch(() => first('new'))
    expect(c.value.textContent).toBe('new')
    include = true
    batch(() => order(3))
    c.dispose()
    batch(() => first('last'))
    a.dispose()
    batch(() => second('gone'))
    expect(seen).toEqual(['left0right', 'right1left', 'right2', 'right3new', 'right3last'])
  })

  it('keeps the original receiver and arity of ordinary readers', () => {
    const button = document.createElement('button')
    const seen: unknown[][] = []
    const root = createRoot(() => {
      bindClass(
        button,
        function (this: unknown) {
          seen.push([this, arguments.length])
          return 'ordinary'
        },
        true,
      )
      __fictRowText(
        button,
        function (this: unknown, value) {
          seen.push([this, arguments.length, value])
          return String(value)
        },
        undefined,
      )
    })
    expect(seen).toEqual([
      [undefined, 0],
      [undefined, 1, undefined],
    ])
    expect(button.textContent).toBe('undefined')
    root.dispose()
  })

  it('keeps the last successful text write across failed reads and repairs external edits', () => {
    const el = document.createElement('span')
    const phase = createSignal(0)
    const failure = new Error('read')
    const raised = vi.fn()
    const root = createRoot(() => {
      registerErrorHandler(raised)
      __fictRowText(
        el,
        text => {
          if (phase() === 1) throw failure
          return text
        },
        'unchanged',
      )
    })
    try {
      const original = el.firstChild
      batch(() => phase(1))
      expect(raised).toHaveBeenCalledWith(failure, { source: 'effect' })
      batch(() => phase(2))
      expect(el.firstChild).toBe(original)
      el.textContent = 'outside'
      batch(() => phase(3))
      expect(el.textContent).toBe('unchanged')
    } finally {
      root.dispose()
    }
  })

  it('reports a failed read to the right root and retries on invalidation', () => {
    const fail = createSignal(true)
    const raised = vi.fn()
    const error = new Error('projection')
    const el = document.createElement('p')
    const root = createRoot(() => {
      registerErrorHandler(raised)
      __fictRowText(
        el,
        value => {
          if (fail()) throw error
          return value
        },
        'restored',
      )
    })
    expect(raised).toHaveBeenCalledWith(error, { source: 'effect' })
    batch(() => fail(false))
    expect(el.textContent).toBe('restored')
    root.dispose()
  })
})

describe('delegated template listeners', () => {
  it('passes the event and receiver to a direct listener under its registration root', () => {
    const el = document.createElement('button') as HTMLButtonElement & { $$click?: EventListener }
    const seen: unknown[] = []
    const failed = new Error('direct handler')
    const follow = vi.fn()
    const root = createRoot(() => {
      registerErrorHandler((err, info) => {
        seen.push([err, info?.eventName])
        return true
      })
      __fictDelegateEvent(el, 'click', function (this: unknown, event) {
        seen.push([this, arguments.length, event, getCurrentRoot()])
        if (seen.length === 1) return follow
        throw failed
      })
      return getCurrentRoot()
    })
    try {
      const invoke = el.$$click!
      const event = new Event('click')
      invoke(event)
      invoke(event)
      expect(follow).toHaveBeenCalledExactlyOnceWith(event)
      expect(follow.mock.contexts[0]).toBe(el)
      expect(seen).toEqual([
        [el, 1, event, root.value],
        [el, 1, event, root.value],
        [failed, 'click'],
      ])
      expect(getCurrentRoot()).toBeUndefined()
    } finally {
      root.dispose()
    }
    expect(el.$$click).toBeUndefined()
  })

  it('reads at dispatch with no receiver and preserves tuple, listener and error semantics', () => {
    const el = document.createElement('button') as HTMLButtonElement & { $$click?: EventListener }
    const seen: unknown[] = []
    const failed = new Error('event getter')
    const first = vi.fn()
    const second = { handleEvent: vi.fn() }
    const root = createRoot(() => {
      registerErrorHandler((err, info) => {
        seen.push([err, info?.eventName])
        return true
      })
      __fictTemplateEvent(el, 'click', function (this: unknown) {
        seen.push([this, arguments.length, getCurrentRoot()])
        if (seen.length === 1) return [first, 'data']
        if (seen.length === 2) return second
        throw failed
      })
      return getCurrentRoot()
    })
    try {
      expect(seen).toEqual([])
      const invoke = el.$$click!
      expect(Object.getOwnPropertyDescriptor(el, '$$click')?.value).toBe(invoke)
      const event = new Event('click')
      invoke(event)
      invoke(event)
      invoke(event)
      expect(first).toHaveBeenCalledExactlyOnceWith('data', event)
      expect(first.mock.contexts[0]).toBe(el)
      expect(second.handleEvent).toHaveBeenCalledExactlyOnceWith(event)
      expect(second.handleEvent.mock.contexts[0]).toBe(second)
      expect(seen).toEqual([
        [undefined, 0, root.value],
        [undefined, 0, root.value],
        [undefined, 0, root.value],
        [failed, 'click'],
      ])
      expect(getCurrentRoot()).toBeUndefined()
    } finally {
      root.dispose()
    }
    expect(el.$$click).toBeUndefined()
  })

  it('updates materialized listener positions in place when the owner shrinks', () => {
    const nodes = Array.from({ length: 32 }, () => document.createElement('button'))
    const heard: number[] = []
    const handle = (i: number) => {
      heard.push(i)
    }
    const owner = createRoot(() => {
      nodes.forEach((node, i) => {
        if (i % 2) __fictTemplateEvent(node, 'click', () => () => handle(i))
        else __fictRowEvent(node, 'click', handle, i)
      })
      const saved = nodes.map(node => Reflect.get(node, '$$click') as EventListener)
      const stack: CleanupList = getCurrentRoot()!.cleanups
      for (let i = 0; i < 16; i++) addEventListener(nodes[i]!, 'click', null, true)
      expect(stack).toHaveLength(16)
      expect(stack[cleanupGaps]).toBeUndefined()
      for (let i = 31; i >= 18; i--) addEventListener(nodes[i]!, 'click', null, true)
      expect(stack).toHaveLength(2)
      return saved
    })
    try {
      for (const node of nodes) {
        const listener = Reflect.get(node, '$$click') as EventListener | undefined
        listener?.(new Event('click'))
      }
      expect(heard).toEqual([16, 17])
    } finally {
      owner.dispose()
    }
    expect(nodes.every(node => !Reflect.get(node, '$$click'))).toBe(true)
    owner.value[18]!(new Event('click'))
    owner.value[19]!(new Event('click'))
    expect(heard).toEqual([16, 17, 18, 19])
  })

  it('isolates replacements across row, template, direct and ordinary listeners', () => {
    const el = document.createElement('button') as HTMLButtonElement & { $$click?: EventListener }
    const seen: unknown[] = []
    const row = createRoot(() => __fictRowEvent(el, 'click', value => seen.push(value), 'row'))
    const original = el.$$click!
    const template = createRoot(() => {
      __fictTemplateEvent(el, 'click', () => () => {
        seen.push(getCurrentRoot())
      })
      return getCurrentRoot()
    })
    const saved = el.$$click!
    const direct = createRoot(() => {
      __fictDelegateEvent(el, 'click', () => {
        seen.push(getCurrentRoot())
      })
      return getCurrentRoot()
    })
    const captured = el.$$click!
    const live = vi.fn()
    const owner = createRoot(() => addEventListener(el, 'click', live, true))
    try {
      row.dispose()
      template.dispose()
      direct.dispose()
      const event = new Event('click')
      el.$$click!(event)
      captured(event)
      saved(event)
      original(event)
      expect(live).toHaveBeenCalledExactlyOnceWith(event)
      expect(seen).toEqual([direct.value, template.value, 'row'])
    } finally {
      owner.dispose()
    }
    expect(el.$$click).toBeUndefined()
  })
})

describe('delegated snapshot events', () => {
  it('keeps saved and unread listeners valid across descriptor cache rotations', () => {
    const button = () =>
      document.createElement('button') as HTMLButtonElement & { $$click?: EventListener }
    const first = button()
    const second = button()
    const replacement = button()
    const later = button()
    const received: unknown[] = []
    const handle = (i: number) => {
      received.push([i, getCurrentRoot()])
    }
    const old = createRoot(() => {
      __fictRowEvent(first, 'click', handle, 1)
      __fictRowEvent(second, 'click', handle, 2)
      return getCurrentRoot()
    })
    const saved = first.$$click!
    const next = createRoot(() => {
      for (let i = 0; i < 2200; i++) {
        __fictRowEvent(replacement, 'click', n => handle(n), i)
      }
      __fictRowEvent(later, 'click', handle, 3)
      return getCurrentRoot()
    })
    const event = new Event('click')
    try {
      second.$$click!(event)
      old.dispose()
      saved(event)
      replacement.$$click!(event)
      later.$$click!(event)
      expect(received).toEqual([
        [2, old.value],
        [1, old.value],
        [2199, next.value],
        [3, next.value],
      ])
    } finally {
      old.dispose()
      next.dispose()
    }
    for (const node of [first, second, replacement, later]) expect(node.$$click).toBeUndefined()
  })

  it('isolates owners and event names when the same reader is shared across hosts', () => {
    const names = ['click', 'click', 'keydown', 'click', '$custom']
    const nodes = names.map(() => document.createElement('button'))
    const received: unknown[] = []
    const handle = (index: number) => {
      received.push([index, getCurrentRoot()])
      throw index
    }
    const caught: unknown[] = []
    const roots = nodes.map((node, i) =>
      createRoot(() => {
        registerErrorHandler((error, info) => {
          caught.push([error, info?.eventName])
          return true
        })
        __fictRowEvent(node, names[i]!, handle, i)
        return getCurrentRoot()
      }),
    )
    try {
      const invoke = nodes.map((node, i) => Reflect.get(node, '$$' + names[i]) as EventListener)
      for (const fn of invoke) fn(new Event('other'))
      roots[1]!.dispose()
      expect(Reflect.get(nodes[0]!, '$$click')).toBe(invoke[0])
      expect(Reflect.get(nodes[1]!, '$$click')).toBeUndefined()
      expect(received).toEqual(roots.map((root, i) => [i, root.value]))
      expect(caught).toEqual(names.map((name, i) => [i, name]))
    } finally {
      for (const root of roots) root.dispose()
    }
  })

  it('uses the registered input and owner across replacements and extracted invokers', () => {
    const button = document.createElement('button') as HTMLButtonElement & {
      $$click?: (e: Event) => void
    }
    const seen: unknown[][] = []
    function callback(this: unknown, value: unknown) {
      seen.push([value, this, getCurrentRoot()])
    }
    const register = (value: unknown) =>
      createRoot(() => {
        __fictRowEvent(button, 'click', callback, value)
        return getCurrentRoot()
      })
    document.body.append(button)
    const a = register(0)
    const saved = button.$$click!
    const b = register(undefined)
    try {
      a.dispose()
      button.click()
      saved(new Event('click'))
      expect(seen).toEqual([
        [undefined, undefined, b.value],
        [0, undefined, a.value],
      ])
      expect(getCurrentRoot()).toBeUndefined()
      b.dispose()
      expect(button.$$click).toBeUndefined()
      button.click()
      expect(seen).toHaveLength(2)
    } finally {
      a.dispose()
      b.dispose()
      button.remove()
    }
  })

  it.each(['set', 'redefine', 'seal'] as const)(
    'respects a manual %s before the first delegated read',
    mode => {
      const el = document.createElement('button') as HTMLButtonElement & {
        $$click?: EventListener
        $$clickData?: unknown
      }
      const first = vi.fn()
      const manual = vi.fn()
      const root = createRoot(() => {
        __fictRowEvent(el, 'click', first, 1)
      })
      if (mode === 'seal') Object.seal(el)
      if (mode === 'redefine') Object.defineProperty(el, '$$click', { value: manual })
      else el.$$click = manual
      el.$$clickData = 'manual'
      root.dispose()
      expect(el.$$click).toBe(manual)
      expect(el.$$clickData).toBe('manual')
      expect(first).not.toHaveBeenCalled()
    },
  )

  it('keeps repeated reads stable and releases only the matching owner on a shared host', () => {
    const el = document.createElement('button') as HTMLButtonElement & {
      $$click?: EventListener
      $$input?: EventListener
    }
    const first = vi.fn()
    const second = vi.fn()
    const one = createRoot(() => __fictRowEvent(el, 'click', first, 'a'))
    const two = createRoot(() => __fictRowEvent(el, 'input', second, 'b'))
    try {
      const saved = el.$$click!
      expect(el.$$click).toBe(saved)
      one.dispose()
      expect(el.$$click).toBeUndefined()
      el.$$input!(new Event('input'))
      expect(second).toHaveBeenCalledWith('b')
      saved(new Event('click'))
      expect(first).toHaveBeenCalledWith('a')
    } finally {
      one.dispose()
      two.dispose()
    }
    expect(el.$$input).toBeUndefined()
  })

  it('can extract a stable callback after the target has been frozen', () => {
    const node = document.createElement('button')
    const calls = vi.fn()
    const errors = vi.fn(() => true)
    const root = createRoot(() => {
      registerErrorHandler(errors)
      __fictRowEvent(node, 'click', calls, 12)
    })
    Object.freeze(node)
    const saved = Reflect.get(node, '$$click') as EventListener
    expect(Reflect.get(node, '$$click')).toBe(saved)
    saved(new Event('click'))
    expect(calls).toHaveBeenCalledWith(12)
    root.dispose()
    // Removing an own field on a frozen host still reaches the boundary.
    expect(errors).toHaveBeenCalledOnce()
  })

  it('retains the existing setter and listener on a non-extensible host', () => {
    const el = document.createElement('button') as HTMLButtonElement & { $$click?: EventListener }
    let stored: EventListener | undefined
    const setter = vi.fn((value: EventListener | undefined) => {
      stored = value
    })
    Object.defineProperty(el, '$$click', { get: () => stored, set: setter })
    Object.assign(el, { $$clickData: undefined })
    Object.preventExtensions(el)
    const handler = vi.fn()
    const root = createRoot(() => __fictRowEvent(el, 'click', handler, 1))
    try {
      el.$$click!(new Event('click'))
      expect(handler).toHaveBeenCalledWith(1)
      expect(setter).toHaveBeenCalledTimes(1)
    } finally {
      root.dispose()
    }
    expect(setter).toHaveBeenLastCalledWith(undefined)
  })

  it('does not retire an extracted handler manually restored after two replacements', () => {
    const el = document.createElement('button') as HTMLButtonElement & { $$click?: EventListener }
    const handler = vi.fn()
    const first = createRoot(() => __fictRowEvent(el, 'click', handler, 1))
    const second = createRoot(() => __fictRowEvent(el, 'click', handler, 2))
    const other = createRoot(() => __fictRowEvent(el, 'keydown', handler, 3))
    const saved = el.$$click!
    const third = createRoot(() => __fictRowEvent(el, 'click', handler, 4))
    el.$$click = saved
    first.dispose()
    second.dispose()
    other.dispose()
    third.dispose()
    expect(el.$$click).toBe(saved)
    el.$$click!(new Event('click'))
    expect(handler).toHaveBeenCalledWith(2)
  })

  it('reports the registration name when an extracted listener receives a different event', () => {
    const node = document.createElement('div')
    const caught = vi.fn()
    const name = '$row:Δ'
    const failure = new Error('extracted')
    let invoke!: EventListener
    const root = createRoot(() => {
      registerErrorHandler(caught)
      __fictRowEvent(
        node,
        name,
        () => {
          throw failure
        },
        undefined,
      )
      invoke = Reflect.get(node, '$$' + name)
      __fictRowEvent(node, name, () => {}, null)
    })
    try {
      invoke(new Event('other'))
      expect(caught).toHaveBeenCalledWith(failure, { source: 'event', eventName: name })
    } finally {
      root.dispose()
    }
  })

  it('routes thrown callbacks through the registration boundary with the original name', () => {
    const button = document.createElement('button')
    const caught = vi.fn()
    const token = { message: 'broken' }
    const root = createRoot(() => {
      registerErrorHandler(caught)
      __fictRowEvent(
        button,
        'change',
        item => {
          throw item
        },
        token,
      )
    })
    document.body.append(button)
    try {
      button.dispatchEvent(new Event('change', { bubbles: true }))
      expect(caught).toHaveBeenCalledWith(token, { source: 'event', eventName: 'change' })
      expect(getCurrentRoot()).toBeUndefined()
    } finally {
      root.dispose()
      button.remove()
    }
  })
})
