import { expect, it, vi } from 'vitest'

import type { FictSSRSession } from '../src/internal'

// Enter each mode first in a fresh runtime. A carrier may already have a
// store before any code has called __fictRunWithSSRSession.
it.each(['stack', 'carrier'])('resumes Suspense in the captured %s session', async mode => {
  vi.resetModules()
  const { render, Suspense, createSuspenseToken } = await import('../src/index')
  const { jsx } = await import('../src/jsx')
  const runtime = await import('../src/internal')
  const { __fictGetCurrentSSRSession: current, __fictRunWithSSRSession: run } = runtime
  const first = runtime.__fictCreateSSRSession()
  const next = runtime.__fictCreateSSRSession()
  let store: FictSSRSession | undefined
  let restore: (() => void) | undefined
  const observed: (FictSSRSession | null)[] = []
  const { token, resolve } = createSuspenseToken()
  const container = document.createElement('div')
  const child = () => {
    observed.push(current())
    if (observed.length === 1) throw token
    return 'done'
  }
  const mount = () =>
    render(
      () =>
        jsx(Suspense, {
          fallback: 'pending',
          children: jsx(child, {}),
          onResolve: () => {
            observed.push(current())
          },
        }),
      container,
    )
  let dispose: (() => void) | undefined
  try {
    if (mode === 'carrier') {
      store = first
      restore = runtime.__fictInstallSSRSessionCarrier({
        getStore: () => store,
        run(session, fn) {
          const previous = store
          store = session
          try {
            return fn()
          } finally {
            store = previous
          }
        },
      })
      dispose = mount()
      store = next
    } else {
      dispose = run(first, mount)
    }
    expect(container.textContent).toBe('pending')
    resolve()
    await Promise.resolve()
    await Promise.resolve()
    expect(container.textContent).toBe('done')
    expect(observed).toHaveLength(3)
    for (const session of observed) expect(session).toBe(first)
    expect(current()).toBe(store ?? null)
    expect(runtime.__fictIsSSRSessionActive()).toBe(false)
  } finally {
    dispose?.()
    restore?.()
  }
})

it.each(['resolve', 'reject'] as const)(
  'revokes the previous session callback before a stale %s on reset',
  async outcome => {
    vi.resetModules()
    const { batch, render, Suspense, createSuspenseToken } = await import('../src/index')
    const { createSignal } = await import('../src/advanced')
    const runtime = await import('../src/internal')
    const session = runtime.__fictCreateSSRSession()
    let runs = 0
    const restore = runtime.__fictInstallSSRSessionCarrier({
      getStore: () => session,
      run(current, fn) {
        expect(current).toBe(session)
        runs++
        return fn()
      },
    })
    const host = document.createElement('div')
    const stale = createSuspenseToken()
    const live = createSuspenseToken()
    const key = createSignal(0)
    let pending = true
    const Child = () => {
      if (pending) throw (key() ? live : stale).token
      return 'ready'
    }
    const rejected = vi.fn()
    const resolved = vi.fn()
    let stop: (() => void) | undefined
    try {
      stop = render(
        () =>
          Suspense({
            children: { type: Child, props: {} },
            fallback: 'pending',
            onResolve: resolved,
            onReject: rejected,
            resetKeys: key,
          }),
        host,
      )
      batch(() => key(1))
      expect(host.textContent).toBe('pending')
      const before = runs
      if (outcome === 'resolve') stale.resolve()
      else stale.reject(new Error('stale'))
      await Promise.resolve()
      expect(runs).toBe(before)
      expect(rejected).not.toHaveBeenCalled()
      expect(resolved).not.toHaveBeenCalled()
      pending = false
      live.resolve()
      await Promise.resolve()
      expect(host.textContent).toBe('ready')
      expect(resolved).toHaveBeenCalledTimes(1)
      expect(runs).toBeGreaterThan(before)
    } finally {
      stop?.()
      restore()
    }
  },
)
