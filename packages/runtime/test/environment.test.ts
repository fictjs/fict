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
