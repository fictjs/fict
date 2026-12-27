import { describe, expect, it } from 'vitest'

import { createSignal } from '../src/advanced'
import { createSuspenseToken, ErrorBoundary, render, Suspense } from '../src/index'
import { __fictProp } from '../src/props'

describe.each([ErrorBoundary, Suspense])('%s reset keys', Boundary => {
  it.each(['getter', 'compiled', 'array'])('tracks a %s prop across retries', async mode => {
    const container = document.createElement('div')
    const key = createSignal<number | undefined>(undefined)
    const read = () => (mode === 'array' ? [key()] : key())
    let blocked = true
    const failure = Boundary === Suspense ? createSuspenseToken().token : new Error('blocked')
    function Child() {
      if (blocked) throw failure
      return 'ready'
    }
    const props =
      mode === 'getter'
        ? {
            get resetKeys() {
              return read()
            },
          }
        : { resetKeys: __fictProp(read) }
    const dispose = render(
      () => ({
        type: Boundary,
        props: Object.assign(props, { fallback: 'blocked', children: { type: Child, props: {} } }),
      }),
      container,
    )
    try {
      await Promise.resolve()
      expect(container.textContent).toBe('blocked')
      blocked = false
      key(1)
      await Promise.resolve()
      expect(container.textContent).toBe('ready')
      blocked = true
      key(2)
      await Promise.resolve()
      expect(container.textContent).toBe('blocked')
    } finally {
      dispose()
    }
  })
})
