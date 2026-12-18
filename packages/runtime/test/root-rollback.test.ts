import { describe, expect, it, vi } from 'vitest'

import { createRoot, hydrate, onDestroy, onMount, render } from '../src/index'
import { hydrateComponent } from '../src/dom'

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
