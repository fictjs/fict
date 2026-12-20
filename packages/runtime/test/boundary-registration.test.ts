import { describe, expect, it, vi } from 'vitest'

import { createSuspenseToken, ErrorBoundary, render } from '../src/index'
import { bindEvent } from '../src/internal'
import { jsx } from '../src/jsx'
import {
  createRootContext,
  destroyRoot,
  handleError,
  handleSuspend,
  popRoot,
  pushRoot,
  registerErrorHandler,
  registerSuspenseHandler,
} from '../src/lifecycle'

describe('boundary registration', () => {
  it.each([true, false])('isolates sibling suspension with inherited boundary = %s', inherit => {
    const parent = createRootContext()
    if (inherit) parent.mountBoundary = { shouldDefer: () => false }
    const first = createRootContext(parent)
    const second = createRootContext(parent)
    const previous = pushRoot(parent)
    try {
      registerSuspenseHandler(() => true)
      expect(handleSuspend(createSuspenseToken().token, first)).toBe(true)
      expect(first.suspended).toBe(true)
      expect(parent.suspended).toBe(false)
      expect(second.suspended).toBe(false)
      expect(handleSuspend(createSuspenseToken().token, second)).toBe(true)
      first.suspended = false
      expect(second.suspended).toBe(true)
    } finally {
      popRoot(previous)
      destroyRoot(first)
      destroyRoot(second)
      destroyRoot(parent)
    }
  })

  it('finds late handlers on an existing ancestor without leaking them to another root', () => {
    const owner = createRootContext()
    const child = createRootContext(owner)
    const unrelated = createRootContext()
    const failure = new Error('child')
    const { token } = createSuspenseToken()
    expect(handleError(failure, undefined, child)).toBe(false)
    expect(handleSuspend(token, child)).toBe(false)
    const error = vi.fn()
    const suspend = vi.fn()
    const previous = pushRoot(owner)
    try {
      registerErrorHandler(error)
      expect(handleError(failure, undefined, child)).toBe(true)
      expect(handleSuspend(token, child)).toBe(false)
      registerSuspenseHandler(suspend)
      expect(handleSuspend(token, child)).toBe(true)
      expect(child.suspended).toBe(true)
      expect(owner.suspended).toBe(false)
      expect(handleError(failure, undefined, unrelated)).toBe(false)
      expect(handleSuspend(token, unrelated)).toBe(false)
    } finally {
      popRoot(previous)
      destroyRoot(owner)
    }
    expect(handleError(failure, undefined, child)).toBe(false)
    expect(handleSuspend(token, child)).toBe(false)
    expect(error).toHaveBeenCalledTimes(1)
    expect(suspend).toHaveBeenCalledTimes(1)
  })
})

describe('event boundary ownership', () => {
  it('indexes detached descendants across branches without materializing live child lists', () => {
    const container = document.body.appendChild(document.createElement('div'))
    const section = document.createElement('section')
    section.innerHTML = '<p><b>First</b></p><div><button>Last</button></div>'
    const button = section.querySelector('button')!
    const first = section.firstChild!
    Object.defineProperty(first, 'childNodes', {
      get() {
        throw new Error('unexpected live list')
      },
    })
    const stop = bindEvent(button, 'click', () => {
      throw new Error('detached')
    })
    const dispose = render(
      () => jsx(ErrorBoundary, { fallback: 'caught', children: section }),
      container,
    )
    try {
      expect(container.textContent).toBe('FirstLast')
      // Its original parent can no longer supply the error route.
      document.body.append(button)
      button.click()
      expect(container.textContent).toBe('caught')
    } finally {
      stop()
      dispose()
      button.remove()
      container.remove()
    }
  })

  it('keeps event routes in a second live boundary when the first root is disposed', () => {
    const first = document.createElement('div')
    const second = document.body.appendChild(document.createElement('div'))
    const button = document.createElement('button')
    const unbind = bindEvent(button, 'click', () => {
      throw new Error('second')
    })
    const disposeFirst = render(
      () => ErrorBoundary({ fallback: 'first', children: 'ready' }),
      first,
    )
    const disposeSecond = render(
      () => ErrorBoundary({ fallback: 'second', children: button }),
      second,
    )
    try {
      disposeFirst()
      disposeFirst()
      button.click()
      expect(second.textContent).toBe('second')
    } finally {
      unbind()
      disposeSecond()
      second.remove()
    }
  })

  it('routes a reused button through its new parent after the previous boundary unmounts', () => {
    const container = document.body.appendChild(document.createElement('div'))
    const button = document.createElement('button')
    const previous = render(
      () => jsx(ErrorBoundary, { fallback: 'old', children: button }),
      container,
    )
    previous()

    const section = document.createElement('section')
    const dispose = render(
      () => jsx(ErrorBoundary, { fallback: 'new', children: section }),
      container,
    )
    // The new boundary saw only the parent during setup.
    section.append(button)
    const stop = bindEvent(button, 'click', () => {
      throw new Error('moved')
    })
    try {
      button.click()
      expect(container.textContent).toBe('new')
    } finally {
      stop()
      dispose()
      container.remove()
    }
  })

  it.each([false, true])(
    'keeps the nearest event boundary when its parent finishes mounting (wrapped = %s)',
    wrapped => {
      const container = document.body.appendChild(document.createElement('div'))
      const button = document.createElement('button')
      const seen: string[] = []
      const Button = () => {
        bindEvent(button, 'click', () => {
          throw new Error('inner click')
        })
        return button
      }
      const inner = jsx(ErrorBoundary, {
        fallback: 'inner',
        onError: () => seen.push('inner'),
        children: jsx(Button, {}),
      })
      const dispose = render(
        () =>
          jsx(ErrorBoundary, {
            fallback: 'outer',
            onError: () => seen.push('outer'),
            children: wrapped ? jsx('section', { children: inner }) : inner,
          }),
        container,
      )
      try {
        button.click()
        expect(seen).toEqual(['inner'])
        expect(container.textContent).toBe('inner')
      } finally {
        dispose()
        container.remove()
      }
    },
  )
})
