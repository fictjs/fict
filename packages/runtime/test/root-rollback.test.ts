import { describe, expect, it, vi } from 'vitest'

import { createScope, createSignal } from '../src/advanced'
import { hydrateComponent } from '../src/hydrate'
import { batch, createEffect, createRoot, hydrate, onDestroy, onMount, render } from '../src/index'

describe('root rollback', () => {
  for (const [name, start] of Object.entries({
    render,
    hydrate,
    hydrateComponent,
    createRoot: (view: () => string) => createRoot(view).dispose,
  })) {
    it.each(['setup', 'mount'])(
      'preserves the ' + name + ' %s failure when cleanup and reporting fail',
      phase => {
        const host = document.createElement('div')
        const primary = new Error(phase)
        const cleanup = vi.fn(() => {
          throw new Error('cleanup')
        })
        const finished = vi.fn()
        const logger = vi.spyOn(console, 'error').mockImplementation(() => {
          throw new Error('logger')
        })
        const view = () => {
          onDestroy(finished)
          onDestroy(cleanup)
          if (phase === 'setup') throw primary
          onMount(() => {
            throw primary
          })
          return ''
        }
        try {
          expect(() => start(view, host)).toThrow(primary)
          expect(cleanup).toHaveBeenCalledOnce()
          expect(finished).toHaveBeenCalledOnce()
          expect(logger).toHaveBeenCalledOnce()
        } finally {
          logger.mockRestore()
        }
        const dispose = render(() => 'next', host)
        expect(host.textContent).toBe('next')
        dispose()
      },
    )

    it('continues to report normal ' + name + ' disposal failures', () => {
      const host = document.createElement('div')
      const cleanup = new Error('cleanup')
      const dispose = start(() => {
        onDestroy(() => {
          throw cleanup
        })
        return ''
      }, host)
      expect(dispose).toThrow(cleanup)
      expect(dispose).not.toThrow()
    })
  }
})

describe('reusable scope rollback', () => {
  it.each(['setup', 'mount'])(
    'preserves a %s failure and leaves a reentrant replacement active',
    phase => {
      const scope = createScope()
      const source = createSignal(0)
      const primary = new Error(phase)
      const secondary = new Error('cleanup')
      const seen: string[] = []
      const logger = vi.spyOn(console, 'error').mockImplementation(() => {
        throw new Error('logger')
      })
      try {
        expect(() =>
          scope.run(() => {
            createEffect(() => {
              seen.push('old' + source())
            })
            onDestroy(() => {
              scope.run(() =>
                createEffect(() => {
                  seen.push('new' + source())
                }),
              )
              throw secondary
            })
            if (phase === 'setup') throw primary
            onMount(() => {
              throw primary
            })
          }),
        ).toThrow(primary)
        expect(logger).toHaveBeenCalledWith(expect.any(String), secondary)
        batch(() => source(1))
        expect(seen).toEqual(['old0', 'new0', 'new1'])
        scope.stop()
        batch(() => source(2))
        expect(seen).toEqual(['old0', 'new0', 'new1'])
      } finally {
        logger.mockRestore()
        scope.stop()
      }
    },
  )
  it('keeps normal replacement cleanup failures observable', () => {
    const scope = createScope()
    const error = new Error('replacement')
    scope.run(() =>
      onDestroy(() => {
        throw error
      }),
    )
    const next = vi.fn()
    try {
      expect(() => scope.run(next)).toThrow(error)
      expect(next).not.toHaveBeenCalled()
      scope.run(next)
      expect(next).toHaveBeenCalledOnce()
    } finally {
      scope.stop()
    }
  })
})
