import { afterEach, describe, expect, it, vi } from 'vitest'

afterEach(() => {
  vi.unstubAllEnvs()
  vi.unstubAllGlobals()
  vi.resetModules()
})

describe('runtime build mode', () => {
  it.each([
    { flag: true, env: 'production', expected: true },
    { flag: false, env: 'development', expected: false },
    { flag: undefined, env: 'development', expected: true },
    { flag: undefined, env: 'production', expected: false },
  ] as const)('loads with __DEV__=$flag and NODE_ENV=$env', async ({ flag, env, expected }) => {
    vi.stubEnv('NODE_ENV', env)
    vi.stubGlobal('__DEV__', flag)
    vi.resetModules()
    const { isDev } = await import('../src/environment')
    const { createMemo, createRoot } = await import('../src/index')
    const owner = createRoot(() => createMemo(() => 'unused'))
    owner.dispose()
    expect(isDev).toBe(expected)
    expect(owner.value).toThrow(
      expected ? 'disposed before its first successful evaluation' : 'FICT:E_DISPOSED_MEMO',
    )
  })
})

describe('memo ownership', () => {
  it.each([true, false])(
    'retires an unread memo registered after disposal (__DEV__=%s)',
    async flag => {
      vi.stubGlobal('__DEV__', flag)
      vi.resetModules()
      const { createMemo, createRoot } = await import('../src/index')
      const { getCurrentRoot, withRootContext } = await import('../src/lifecycle')
      const owner = createRoot(() => getCurrentRoot()!)
      owner.dispose()
      const read = vi.fn(() => 42)
      const equals = vi.fn(() => false)
      const memo = withRootContext(owner.value, () => createMemo(read, { equals }))
      expect(memo).toThrow(
        flag ? 'disposed before its first successful evaluation' : 'FICT:E_DISPOSED_MEMO',
      )
      expect(read).not.toHaveBeenCalled()
      expect(equals).not.toHaveBeenCalled()
      expect(owner.value.cleanups).toHaveLength(0)
    },
  )
  it.each([true, false])(
    'drains a memo created during teardown and freezes its last value (__DEV__=%s)',
    async flag => {
      vi.stubGlobal('__DEV__', flag)
      vi.resetModules()
      const { createMemo, createRoot, onDestroy } = await import('../src/index')
      const { createSignal } = await import('../src/advanced')
      const { getCurrentRoot } = await import('../src/lifecycle')
      const source = createSignal(3)
      let memo!: () => number
      const read = vi.fn(() => source())
      const owner = createRoot(() => {
        onDestroy(() => {
          memo = createMemo(read)
          expect(memo()).toBe(3)
        })
        return getCurrentRoot()!
      })
      owner.dispose()
      source(4)
      expect(memo()).toBe(3)
      expect(read).toHaveBeenCalledOnce()
      expect(owner.value.cleanups).toHaveLength(0)
    },
  )
})
