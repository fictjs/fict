import { describe, expect, it, vi } from 'vitest'

import { createSignal } from '../src/advanced'
import { createRoot, batch } from '../src/index'
import { __fictRowClass, __fictRowText, bindClass } from '../src/internal'
import { getCurrentRoot, registerErrorHandler } from '../src/lifecycle'

describe('shared snapshot readers', () => {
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
      __fictRowText(button, value => String(value), undefined)
    })
    expect(seen).toEqual([[undefined, 0]])
    expect(button.textContent).toBe('undefined')
    root.dispose()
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
