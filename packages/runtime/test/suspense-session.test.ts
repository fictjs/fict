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

it.each(['global', 'stack', 'carrier'])(
  'captures nested stream hooks on the first %s render and restores the boundary stack',
  async mode => {
    vi.resetModules()
    const { render, Suspense, ErrorBoundary, createSuspenseToken } = await import('../src/index')
    const { jsx } = await import('../src/jsx')
    const api = await import('../src/internal')
    const { __fictGetCurrentSSRBoundary: current } = await import('../src/ssr-stream')
    const session = api.__fictCreateSSRSession()
    const ids: (string | null)[] = []
    const pending = vi.fn()
    const resolved = vi.fn()
    const hooks = {
      registerErrorBoundary() {
        ids.push(current())
        return 'outer'
      },
      registerBoundary() {
        ids.push(current())
        return 'inner'
      },
      boundaryPending: pending,
      boundaryResolved: resolved,
    }
    const { token, resolve } = createSuspenseToken()
    let waiting = true
    const Child = () => {
      ids.push(current())
      if (waiting) throw token
      return 'done'
    }
    const host = document.createElement('div')
    const mount = () =>
      render(
        () =>
          jsx(ErrorBoundary, {
            fallback: 'error',
            children: jsx(Suspense, { fallback: 'waiting', children: jsx(Child, {}) }),
          }),
        host,
      )
    let restore: (() => void) | undefined
    let stop: (() => void) | undefined
    try {
      if (mode === 'global') api.__fictSetSSRStreamHooks(hooks)
      else session.streamHooks = hooks
      if (mode === 'carrier') {
        restore = api.__fictInstallSSRSessionCarrier({
          getStore: () => session,
          run: (_, fn) => fn(),
        })
      }
      stop = mode === 'stack' ? api.__fictRunWithSSRSession(session, mount) : mount()
      expect(host.textContent).toBe('waiting')
      expect(ids).toEqual([null, 'outer', 'inner'])
      expect(pending).toHaveBeenCalledExactlyOnceWith('inner')
      expect(current()).toBeNull()
      expect(session.boundaryStack).toEqual([])
      restore?.()
      api.__fictSetSSRStreamHooks(null)
      waiting = false
      resolve()
      await Promise.resolve()
      await Promise.resolve()
      expect(ids).toEqual([null, 'outer', 'inner', 'inner'])
      expect(resolved).toHaveBeenCalledExactlyOnceWith('inner')
      expect(host.textContent).toBe('done')
      expect(session.boundaryStack).toEqual([])
      expect(current()).toBeNull()
    } finally {
      stop?.()
      restore?.()
      api.__fictSetSSRStreamHooks(null)
    }
  },
)
