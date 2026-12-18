import { describe, expect, it, vi } from 'vitest'

import { createSignal, reactive } from '../src/advanced'
import { createConditional, insert, insertBetween } from '../src/compiled-children'
import { assign } from '../src/compiled-props'
import { createElement } from '../src/dom'
import {
  batch,
  createEffect,
  createPortal,
  createRoot,
  ErrorBoundary,
  onDestroy,
  render,
} from '../src/index'
import { createKeyedList } from '../src/list-helpers'
import { registerErrorHandler } from '../src/lifecycle'
import { dynamic } from './compiled-child'

describe('rollback under a mounted error boundary', () => {
  for (const phase of ['destroy', 'effect']) {
    it.each([
      'vnode',
      'getter',
      'row',
      'prior row',
      'prior vnode',
      'inherited root',
      'insert',
      'between',
      'assigned',
      'insert component',
      'between component',
      'assigned component',
      'conditional',
      'portal',
    ])('delivers one %s failure if ' + phase + ' cleanup also fails', mode => {
      const host = document.createElement('div')
      const reject = createSignal(false)
      const primary = new Error('render')
      const secondary = new Error('cleanup')
      const cleanup = vi.fn(() => {
        throw secondary
      })
      const prepare = () => {
        if (phase === 'destroy') onDestroy(cleanup)
        else createEffect(() => cleanup)
      }
      const fail = (): never => {
        prepare()
        throw primary
      }
      const Before = () => {
        prepare()
        return 'staged'
      }
      const Child = () => {
        throw primary
      }
      const Main = () => {
        if (mode === 'row' || mode === 'prior row') {
          const list = createKeyedList<number>(
            () => (reject() ? [1, 2, 3] : [1]),
            id => id,
            read => {
              if (read() === 2 && mode === 'prior row') prepare()
              if (read() === 3) {
                if (mode === 'row') prepare()
                throw primary
              }
              return document.createTextNode(String(read()))
            },
          )
          const box = document.createElement('div')
          box.append(list.marker)
          list.flush?.()
          onDestroy(list.dispose)
          return box
        }
        const read = () => {
          if (!reject()) return 'ready'
          if (mode === 'inherited root') return createRoot(fail, { inherit: true }).value
          if (mode === 'getter' || mode === 'insert' || mode === 'between' || mode === 'assigned')
            return fail()
          if (mode === 'prior vnode')
            return [
              { type: Before, props: {} },
              { type: Child, props: {} },
            ]
          return { type: fail, props: {} }
        }
        const box = document.createElement('div')
        if (mode === 'conditional') {
          const branch = createConditional(reject, fail, createElement, () => 'ready')
          box.append(branch.marker)
          branch.flush?.()
          onDestroy(branch.dispose)
        } else if (mode === 'portal') createPortal(read, box)
        else if (mode.startsWith('insert')) insert(box, read, createElement)
        else if (mode.startsWith('assigned')) assign(box, { children: reactive(read) })
        else if (mode.startsWith('between')) {
          const start = document.createComment('start')
          const end = document.createComment('end')
          box.append(start, end)
          insertBetween(start, end, read, createElement)
        } else return dynamic(read)
        return box
      }
      const logger = vi.spyOn(console, 'error').mockImplementation(() => {})
      const onError = vi.fn()
      const fallback = vi.fn(() => 'fallback')
      const stop = render(
        () => ({
          type: ErrorBoundary,
          props: { children: { type: Main, props: {} }, onError, fallback },
        }),
        host,
      )
      try {
        batch(() => reject(true))
        expect(host.textContent).toBe('fallback')
        expect(onError).toHaveBeenCalledExactlyOnceWith(primary)
        expect(fallback).toHaveBeenCalledOnce()
        expect(cleanup).toHaveBeenCalledOnce()
        expect(logger).toHaveBeenCalledWith(expect.any(String), secondary)
      } finally {
        logger.mockRestore()
        stop()
      }
    })
  }
  it('lets the failing root handle its own cleanup before reporting to its owner', () => {
    const parent = vi.fn()
    const local = vi.fn()
    const failure = new Error('setup')
    const cleanup = new Error('cleanup')
    const owner = createRoot(() => {
      registerErrorHandler(parent)
      expect(() =>
        createRoot(
          () => {
            registerErrorHandler(local)
            onDestroy(() => {
              throw cleanup
            })
            throw failure
          },
          { inherit: true },
        ),
      ).toThrow(failure)
    })
    try {
      expect(parent).not.toHaveBeenCalled()
      expect(local).toHaveBeenCalledWith(cleanup, { source: 'cleanup' })
    } finally {
      owner.dispose()
    }
  })
})
