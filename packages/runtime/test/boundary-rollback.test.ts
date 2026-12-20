import { describe, expect, it, vi } from 'vitest'

import { createSignal, reactive } from '../src/advanced'
import { batch, createRoot, ErrorBoundary, onDestroy, render, Suspense } from '../src/index'
import { jsx } from '../src/jsx'
import { getCurrentRoot, registerErrorHandler, type RootContext } from '../src/lifecycle'
import { __fictSetSSRStreamHooks } from '../src/ssr-stream'

describe('error boundary rollback', () => {
  it.each(['abandon', 'cleanup', 'both'])(
    'releases the child and boundary after a failing %s callback',
    phase => {
      const host = document.createElement('div')
      const failure = new Error('stream')
      const childFailure = new Error('destroy')
      const reportFailure = new Error('onError')
      const destroyed = vi.fn()
      let child!: RootContext
      const Child = () => {
        child = getCurrentRoot()!
        onDestroy(() => {
          destroyed()
          if (phase !== 'abandon') throw childFailure
        })
        return 'ready'
      }
      __fictSetSSRStreamHooks({
        registerErrorBoundary: () => 'boundary',
        boundaryAbandoned() {
          if (phase !== 'cleanup') throw failure
        },
      })
      try {
        const stop = render(
          () =>
            jsx(ErrorBoundary, {
              fallback: 'caught',
              children: { type: Child, props: {} },
              onError() {
                throw reportFailure
              },
            }),
          host,
        )
        expect(host.textContent).toBe('ready')
        const boundary = child.parent!
        expect(() => stop()).toThrow(phase === 'cleanup' ? reportFailure : failure)
        expect(destroyed).toHaveBeenCalledOnce()
        expect(child.destroyed).toBe(true)
        expect(boundary.destroyed).toBe(true)
        expect(host.textContent).toBe('')
        stop()
        expect(destroyed).toHaveBeenCalledOnce()
      } finally {
        __fictSetSSRStreamHooks(null)
      }
    },
  )

  it.each(['initial', 'reset'])('renders one fallback for a rejected %s attempt', phase => {
    const host = document.createElement('div')
    const primary = new Error('render')
    const secondary = new Error('cleanup')
    const cleanup = vi.fn(() => {
      throw secondary
    })
    const key = createSignal(0)
    const Child = () => {
      if (key() === 2 || (phase === 'reset' && !key())) return 'ready'
      onDestroy(cleanup)
      throw primary
    }
    const logger = vi.spyOn(console, 'error').mockImplementation(() => {
      throw new Error('logger')
    })
    const onError = vi.fn()
    const fallback = vi.fn(() => 'fallback')
    let stop: (() => void) | undefined
    try {
      stop = render(
        () =>
          jsx(ErrorBoundary, {
            fallback,
            onError,
            resetKeys: reactive(() => [key()]),
            children: { type: Child, props: {} },
          }),
        host,
      )
      if (phase === 'reset') {
        expect(host.textContent).toBe('ready')
        batch(() => key(1))
      }
      expect(host.textContent).toBe('fallback')
      expect(onError).toHaveBeenCalledExactlyOnceWith(primary)
      expect(fallback).toHaveBeenCalledOnce()
      expect(cleanup).toHaveBeenCalledOnce()
      expect(logger).toHaveBeenCalledWith(expect.any(String), secondary)
      batch(() => key(2))
      expect(host.textContent).toBe('ready')
    } finally {
      logger.mockRestore()
      stop?.()
    }
  })

  it('preserves a fallback failure without muting cleanup in a different root', () => {
    const host = document.createElement('div')
    const initial = new Error('initial')
    const failure = new Error('fallback')
    const secondary = new Error('cleanup')
    const independent = new Error('independent')
    const handled: unknown[] = []
    const other = createRoot(() => {
      registerErrorHandler(error => {
        handled.push(error)
      })
      onDestroy(() => {
        throw independent
      })
    })
    const logger = vi.spyOn(console, 'error').mockImplementation(() => {})
    try {
      expect(() =>
        render(
          () =>
            jsx(ErrorBoundary, {
              children: {
                type: () => {
                  throw initial
                },
                props: {},
              },
              fallback: () => {
                onDestroy(() => {
                  other.dispose()
                  throw secondary
                })
                throw failure
              },
            }),
          host,
        ),
      ).toThrow(failure)
      expect(handled).toEqual([independent])
      expect(logger).toHaveBeenCalledWith(expect.any(String), secondary)
    } finally {
      logger.mockRestore()
      other.dispose()
    }
  })
})

describe('Suspense rollback', () => {
  it.each(['standalone', 'initial', 'update'])(
    'propagates only the rejected %s render to the enclosing boundary',
    mode => {
      const host = document.createElement('div')
      const primary = new Error('suspense')
      const secondary = new Error('cleanup')
      const key = createSignal(0)
      const cleanup = vi.fn(() => {
        throw secondary
      })
      const Child = () => {
        if (mode === 'update' && !key()) return 'ready'
        onDestroy(cleanup)
        throw primary
      }
      const onError = vi.fn()
      const suspense = jsx(Suspense, {
        fallback: 'loading',
        children: { type: Child, props: {} },
        resetKeys: reactive(() => key()),
      })
      const logger = vi.spyOn(console, 'error').mockImplementation(() => {
        throw new Error('logger')
      })
      let stop: (() => void) | undefined
      try {
        if (mode === 'standalone') expect(() => render(() => suspense, host)).toThrow(primary)
        else {
          stop = render(
            () => jsx(ErrorBoundary, { fallback: 'error', onError, children: suspense }),
            host,
          )
          if (mode === 'update') {
            expect(host.textContent).toBe('ready')
            batch(() => key(1))
          }
          expect(host.textContent).toBe('error')
          expect(onError).toHaveBeenCalledExactlyOnceWith(primary)
        }
        expect(cleanup).toHaveBeenCalledOnce()
        expect(logger).toHaveBeenCalledWith(expect.any(String), secondary)
      } finally {
        logger.mockRestore()
        stop?.()
      }
    },
  )
})
