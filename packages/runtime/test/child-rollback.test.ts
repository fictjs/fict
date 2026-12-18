import { describe, expect, it, vi } from 'vitest'

import { createSignal, reactive } from '../src/advanced'
import { createChildBinding } from '../src/binding'
import { createElement } from '../src/dom'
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
