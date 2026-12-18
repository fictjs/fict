import { describe, expect, it, vi } from 'vitest'

import { createSignal, reactive } from '../src/advanced'
import { createChildBinding } from '../src/binding'
import { createConditional, insert, insertBetween } from '../src/compiled-children'
import { assign } from '../src/compiled-props'
import { createElement } from '../src/dom'
import { withHydration, __fictEnterHydration, __fictExitHydration } from '../src/hydration'
import { registerErrorHandler } from '../src/lifecycle'
import { batch, onDestroy, onMount, render } from '../src/index'

describe('dynamic child rollback', () => {
  it('preserves a getter failure and releases a rejected evaluation exactly once', () => {
    const host = document.createElement('div')
    const step = createSignal(0)
    const failure = new Error('getter')
    const cleanup = vi.fn(() => {
      throw new Error('cleanup')
    })
    const logger = vi.spyOn(console, 'error').mockImplementation(() => {
      throw new Error('logger')
    })
    const stop = render(() => {
      const box = document.createElement('div')
      createChildBinding(
        box,
        reactive(() => {
          if (step() === 1) {
            onDestroy(cleanup)
            throw failure
          }
          return String(step())
        }),
        createElement,
      )
      return box
    }, host)
    try {
      expect(() => batch(() => step(1))).toThrow(failure)
      expect(host.textContent).toBe('0')
      expect(cleanup).toHaveBeenCalledTimes(1)
      expect(logger).toHaveBeenCalledOnce()
      batch(() => step(2))
      expect(host.textContent).toBe('2')
    } finally {
      logger.mockRestore()
      stop()
    }
    expect(cleanup).toHaveBeenCalledTimes(1)
  })

  it('keeps the first mount error when tearing down an initial child binding', () => {
    const box = document.createElement('div')
    const failure = new Error('mount')
    const secondary = new Error('cleanup')
    const logger = vi.spyOn(console, 'error').mockImplementation(() => {})
    try {
      expect(() =>
        createChildBinding(
          box,
          () => {
            onMount(() => {
              throw failure
            })
            onDestroy(() => {
              throw secondary
            })
            return 'initial'
          },
          createElement,
        ),
      ).toThrow(failure)
      expect(box.childNodes).toHaveLength(0)
      expect(logger).toHaveBeenCalledWith(expect.any(String), secondary)
    } finally {
      logger.mockRestore()
    }
  })
})

describe('compiled child rollback', () => {
  function mount(mode: string, box: HTMLElement, content: () => string, track?: () => unknown) {
    const child = () => {
      track?.()
      return { type: content, props: {} }
    }
    if (mode === 'insert') insert(box, child, createElement)
    else if (mode === 'between') {
      const start = document.createComment('start')
      const end = document.createComment('end')
      box.append(start, end)
      insertBetween(start, end, child, createElement)
    } else assign(box, { children: reactive(child) })
  }
  it.each(['insert', 'between', 'assigned'])(
    'reports the original %s failure after a rollback error',
    mode => {
      const host = document.createElement('div')
      const version = createSignal(0)
      const primary = new Error('rejected child')
      const cleanup = vi.fn(() => {
        throw new Error('child cleanup')
      })
      const logger = vi.spyOn(console, 'error').mockImplementation(() => {
        throw new Error('logger')
      })
      const stop = render(() => {
        const box = document.createElement('div')
        const child = () => {
          if (version() === 1) {
            onDestroy(cleanup)
            throw primary
          }
          return String(version())
        }
        mount(mode, box, child, version)
        return box
      }, host)
      try {
        expect(host.textContent).toBe('0')
        expect(() => batch(() => version(1))).toThrow(primary)
        expect(cleanup).toHaveBeenCalledOnce()
        batch(() => version(2))
        expect(host.textContent).toBe('2')
      } finally {
        logger.mockRestore()
        stop()
      }
      expect(cleanup).toHaveBeenCalledOnce()
    },
  )
  it.each(['insert', 'between', 'assigned'])(
    'reports the cleanup when the %s error was already handled',
    mode => {
      const host = document.createElement('div')
      const primary = new Error('handled')
      const cleanup = new Error('cleanup')
      const logger = vi.spyOn(console, 'error').mockImplementation(() => {})
      try {
        expect(() =>
          render(() => {
            const box = document.createElement('div')
            registerErrorHandler(error => error === primary)
            mount(mode, box, () => {
              onDestroy(() => {
                throw cleanup
              })
              throw primary
            })
            return box
          }, host),
        ).toThrow(cleanup)
      } finally {
        logger.mockRestore()
      }
    },
  )
  it.each(['insert', 'between', 'assigned'])(
    'preserves a failing %s error handler over a cleanup error',
    mode => {
      const host = document.createElement('div')
      const primary = new Error('render')
      const secondary = new Error('cleanup')
      const logger = vi.spyOn(console, 'error').mockImplementation(() => {})
      let caught: unknown = 'none'
      try {
        render(() => {
          const box = document.createElement('div')
          registerErrorHandler(error => {
            if (error === primary) throw undefined
            return false
          })
          mount(mode, box, () => {
            onDestroy(() => {
              throw secondary
            })
            throw primary
          })
          return box
        }, host)
      } catch (error) {
        caught = error
      } finally {
        logger.mockRestore()
      }
      expect(caught).toBeUndefined()
    },
  )
  it.each(['insert', 'between', 'assigned'])(
    'keeps the %s mount error when disposal also fails',
    mode => {
      const box = document.createElement('div')
      const primary = new Error('mount')
      const cleanup = vi.fn(() => {
        throw new Error('cleanup')
      })
      const logger = vi.spyOn(console, 'error').mockImplementation(() => {})
      try {
        expect(() =>
          mount(mode, box, () => {
            onMount(() => {
              throw primary
            })
            onDestroy(cleanup)
            return 'mounted'
          }),
        ).toThrow(primary)
        expect(cleanup).toHaveBeenCalledOnce()
        expect(box.textContent).toBe('')
      } finally {
        logger.mockRestore()
      }
    },
  )
})

describe('conditional rollback', () => {
  it.each(['render', 'create', 'insert'])(
    'keeps the previous branch on a rejected %s and failed cleanup',
    phase => {
      const host = document.createElement('div')
      const show = createSignal(false)
      const failure = new Error(phase)
      const cleanup = vi.fn(() => {
        throw new Error('cleanup')
      })
      const logger = vi.spyOn(console, 'error').mockImplementation(() => {
        throw new Error('reporter')
      })
      let reject = true
      const handle = createConditional(
        show,
        () => {
          if (reject) {
            onDestroy(cleanup)
            if (phase === 'render') throw failure
          }
          return 'new'
        },
        value => {
          if (reject && phase === 'create' && value === 'new') throw failure
          return createElement(value)
        },
        () => 'old',
      )
      host.append(handle.marker)
      handle.flush?.()
      const old = host.firstChild?.nextSibling
      const insert = host.insertBefore.bind(host)
      const spy = vi.spyOn(host, 'insertBefore').mockImplementation((node, ref) => {
        const inserted = insert(node, ref)
        if (phase === 'insert' && reject) throw failure
        return inserted
      })
      try {
        expect(() => batch(() => show(true))).toThrow(failure)
        expect(host.textContent).toBe('old')
        expect(host.firstChild?.nextSibling).toBe(old)
        expect(cleanup).toHaveBeenCalledOnce()
        reject = false
        batch(() => show(false))
        batch(() => show(true))
        expect(host.textContent).toBe('new')
      } finally {
        spy.mockRestore()
        logger.mockRestore()
        handle.dispose()
      }
      expect(cleanup).toHaveBeenCalledOnce()
    },
  )

  it('preserves a rejected branch while claiming a server range', () => {
    const host = document.createElement('div')
    const start = document.createComment('start')
    const end = document.createComment('end')
    host.append(start, 'server', end)
    const failure = new Error('hydrate')
    const cleanup = vi.fn(() => {
      throw new Error('cleanup')
    })
    const logger = vi.spyOn(console, 'error').mockImplementation(() => {})
    __fictEnterHydration()
    try {
      expect(() =>
        withHydration(host, () =>
          createConditional(
            () => true,
            () => {
              onDestroy(cleanup)
              throw failure
            },
            createElement,
            undefined,
            start,
            end,
          ),
        ),
      ).toThrow(failure)
      expect(cleanup).toHaveBeenCalledOnce()
      expect(start.parentNode).toBe(host)
      expect(end.parentNode).toBe(host)
    } finally {
      __fictExitHydration()
      logger.mockRestore()
    }
  })
  it('keeps the original mount failure during initial conditional setup', () => {
    const failure = new Error('mount')
    const cleanup = vi.fn(() => {
      throw new Error('cleanup')
    })
    const logger = vi.spyOn(console, 'error').mockImplementation(() => {})
    try {
      expect(() =>
        createConditional(
          () => true,
          () => {
            onMount(() => {
              throw failure
            })
            onDestroy(cleanup)
            return 'content'
          },
          createElement,
        ),
      ).toThrow(failure)
      expect(cleanup).toHaveBeenCalledOnce()
    } finally {
      logger.mockRestore()
    }
  })
})
