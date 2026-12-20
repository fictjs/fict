import { afterEach, describe, expect, it, vi } from 'vitest'

type CycleGuardModule = typeof import('../src/cycle-guard')

async function loadCycleGuardForEnv(nodeEnv: string): Promise<CycleGuardModule> {
  const previousEnv = process.env.NODE_ENV
  process.env.NODE_ENV = nodeEnv
  vi.resetModules()
  const mod = await import('../src/cycle-guard')
  process.env.NODE_ENV = previousEnv
  return mod
}

afterEach(() => {
  vi.restoreAllMocks()
  vi.resetModules()
})

describe('cycle guard defaults', () => {
  it('enables guards by default in development', async () => {
    const mod = await loadCycleGuardForEnv('development')
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})

    mod.resetCycleProtectionStateForTests()
    mod.setCycleProtectionOptions({
      maxFlushCyclesPerMicrotask: 1,
      maxEffectRunsPerFlush: 1,
      devMode: false,
    })

    mod.beginFlushGuard()
    expect(mod.beforeEffectRunGuard()).toBe(true)
    expect(mod.beforeEffectRunGuard()).toBe(false)
    mod.endFlushGuard()

    expect(
      warn.mock.calls.some(
        ([msg]) => typeof msg === 'string' && msg.includes('flush-budget-exceeded'),
      ),
    ).toBe(true)
  })

  it('retains a non-disableable high-threshold flush guard in production', async () => {
    const mod = await loadCycleGuardForEnv('production')
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})

    mod.resetCycleProtectionStateForTests()
    mod.beginFlushGuard()
    let lastAllowed = false
    for (let run = 0; run < mod.CYCLE_PROTECTION_HARD_LIMITS.effectRunsPerFlush; run++) {
      lastAllowed = mod.beforeEffectRunGuard()
    }
    expect(lastAllowed).toBe(true)
    expect(mod.beforeEffectRunGuard()).toBe(false)
    mod.endFlushGuard()

    expect(warn).toHaveBeenCalledWith('[fict] cycle protection triggered: flush-budget-exceeded', {
      effectRuns: mod.CYCLE_PROTECTION_HARD_LIMITS.effectRunsPerFlush + 1,
      limit: mod.CYCLE_PROTECTION_HARD_LIMITS.effectRunsPerFlush,
      hardLimit: true,
    })
  })

  it('retains a non-disableable root re-entry guard in production', async () => {
    const mod = await loadCycleGuardForEnv('production')
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    const root = {}

    mod.resetCycleProtectionStateForTests()
    for (let depth = 0; depth < mod.CYCLE_PROTECTION_HARD_LIMITS.rootReentrantDepth; depth++) {
      expect(mod.enterRootGuard(root)).toBe(true)
    }
    expect(mod.enterRootGuard(root)).toBe(false)

    expect(warn).toHaveBeenCalledWith('[fict] cycle protection triggered: root-reentry', {
      depth: mod.CYCLE_PROTECTION_HARD_LIMITS.rootReentrantDepth + 1,
      limit: mod.CYCLE_PROTECTION_HARD_LIMITS.rootReentrantDepth,
      hardLimit: true,
    })

    for (let depth = 0; depth < mod.CYCLE_PROTECTION_HARD_LIMITS.rootReentrantDepth; depth++) {
      mod.exitRootGuard(root)
    }
  })

  it('preserves configured errors across partial option changes and resets in production', async () => {
    const mod = await loadCycleGuardForEnv('production')
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    mod.setCycleProtectionOptions({ enabled: true, devMode: true })
    mod.setCycleProtectionOptions({ maxEffectRunsPerFlush: 0, maxRootReentrantDepth: 0 })
    mod.beginFlushGuard()
    expect(() => mod.beforeEffectRunGuard()).toThrow('flush-budget-exceeded')
    expect(() => mod.enterRootGuard({})).toThrow('root-reentry')
    mod.endFlushGuard()
    mod.resetCycleProtectionStateForTests()
    mod.setCycleProtectionOptions({ enabled: true, maxEffectRunsPerFlush: 0 })
    mod.beginFlushGuard()
    expect(mod.beforeEffectRunGuard()).toBe(false)
    expect(warn).toHaveBeenCalledTimes(1)
    mod.endFlushGuard()
  })

  it('applies late production limits to effects and roots already in progress', async () => {
    const mod = await loadCycleGuardForEnv('production')
    const root = {}
    const effect = {}
    mod.beginFlushGuard()
    expect(mod.beforeEffectRunGuard(effect)).toBe(true)
    expect(mod.enterRootGuard(root)).toBe(true)

    mod.setCycleProtectionOptions({
      enabled: true,
      devMode: true,
      maxEffectRunsPerFlush: 1,
      maxRootReentrantDepth: 1,
      enableWindowWarning: false,
    })
    expect(mod.beforeEffectRunGuard({})).toBe(true)
    expect(() => mod.beforeEffectRunGuard(effect)).toThrow('flush-budget-exceeded')
    expect(() => mod.enterRootGuard(root)).toThrow('root-reentry')
    mod.exitRootGuard(root)
    mod.endFlushGuard()

    mod.beginFlushGuard()
    expect(mod.enterRootGuard(root)).toBe(true)
    expect(mod.beforeEffectRunGuard(effect)).toBe(true)
    mod.exitRootGuard(root)
    mod.endFlushGuard()
  })

  it('retains the current peak when configuring a production window mid-flush', async () => {
    const mod = await loadCycleGuardForEnv('production')
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    mod.beginFlushGuard()
    expect(mod.beforeEffectRunGuard()).toBe(true)
    mod.setCycleProtectionOptions({
      enabled: true,
      windowSize: 1,
      highUsageRatio: 0.5,
      maxEffectRunsPerFlush: 2,
      enableBackoffWarning: true,
    })
    mod.endFlushGuard()
    expect(warn).toHaveBeenCalledWith('[fict] cycle protection triggered: high-usage-window', {
      windowSize: 1,
      ratio: 0.5,
    })
    mod.beginFlushGuard()
    expect(mod.beforeEffectRunGuard()).toBe(true)
    mod.endFlushGuard()
    expect(warn).toHaveBeenCalledTimes(1)
  })

  it('suppresses duplicate warnings only until the root unwinds', async () => {
    const mod = await loadCycleGuardForEnv('production')
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    const root = {}
    mod.setCycleProtectionOptions({ enabled: true, maxRootReentrantDepth: 1 })
    for (const count of [1, 2]) {
      expect(mod.enterRootGuard(root)).toBe(true)
      expect(mod.enterRootGuard(root)).toBe(false)
      expect(mod.enterRootGuard(root)).toBe(false)
      expect(warn).toHaveBeenCalledTimes(count)
      mod.exitRootGuard(root)
    }
  })

  it('reports production guard trips without trusting optional DevTools methods', async () => {
    const mod = await loadCycleGuardForEnv('production')
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    const error = vi.spyOn(console, 'error').mockImplementation(() => {})
    const observer = vi.fn().mockRejectedValue(new Error('offline'))
    const hook = { cycleDetected: observer }
    vi.stubGlobal('__FICT_DEVTOOLS_HOOK__', hook)
    try {
      mod.setCycleProtectionOptions({ enabled: true, maxRootReentrantDepth: 0 })
      expect(mod.enterRootGuard({})).toBe(false)
      await Promise.resolve()
      expect(observer).toHaveBeenCalledWith({
        reason: 'root-reentry',
        detail: { depth: 1, limit: 0, hardLimit: false },
      })
      expect(observer.mock.contexts[0]).toBe(hook)
      expect(error).toHaveBeenCalledTimes(1)
      vi.stubGlobal('__FICT_DEVTOOLS_HOOK__', { cycleDetected: 42 })
      expect(mod.enterRootGuard({})).toBe(false)
      expect(warn).toHaveBeenCalledTimes(2)
    } finally {
      vi.unstubAllGlobals()
      mod.resetCycleProtectionStateForTests()
    }
  })
})
