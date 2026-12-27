import { reportDevtoolsCycle } from './devtools'
import { isDev } from './environment'

export interface CycleProtectionOptions {
  /** Enable configurable guards and warnings. Immutable hard limits always remain active. */
  enabled?: boolean
  /** Maximum executions of the same effect in one flush (legacy option name). */
  maxFlushCyclesPerMicrotask?: number
  /** Secondary per-effect execution limit; independent effects do not share a budget. */
  maxEffectRunsPerFlush?: number
  windowSize?: number
  highUsageRatio?: number
  maxRootReentrantDepth?: number
  enableWindowWarning?: boolean
  devMode?: boolean
  /** Enable backoff warnings before the configurable effect-run limit */
  enableBackoffWarning?: boolean
  /** Ratio at which to show first backoff warning (default 0.5) */
  backoffWarningRatio?: number
}

interface CycleWindowEntry {
  used: number
  budget: number
}

const enum HardLimit {
  EffectRuns = 100_000,
  RootDepth = 100,
}

/** Non-disableable ceilings that keep production from spinning indefinitely. */
export const CYCLE_PROTECTION_HARD_LIMITS = /* @__PURE__ */ Object.freeze({
  effectRunsPerFlush: HardLimit.EffectRuns,
  rootReentrantDepth: HardLimit.RootDepth,
  windowSize: 100,
})

// Keep the build flag inline so bundlers can fold the entire configurable
// diagnostics subsystem out of production bundles that never call
// setCycleProtectionOptions (a local alias is not propagated by all minifiers).
let diagnostics = (
  typeof __DEV__ !== 'undefined'
    ? __DEV__
    : typeof process !== 'undefined' && process.env?.NODE_ENV !== 'production'
)
  ? /* @__PURE__ */ createDiagnostics()
  : undefined

function createDiagnostics() {
  const defaultUsageRatio = 0.8
  let options: Required<CycleProtectionOptions> = {
    enabled: isDev,
    maxFlushCyclesPerMicrotask: 10_000,
    maxEffectRunsPerFlush: 20_000,
    windowSize: 5,
    highUsageRatio: defaultUsageRatio,
    maxRootReentrantDepth: 10,
    enableWindowWarning: true,
    devMode: isDev,
    enableBackoffWarning: isDev,
    backoffWarningRatio: 0.5,
  }

  // An explicitly undefined option must not change the current enabled state.
  let enabled = isDev
  let windowUsage: CycleWindowEntry[] = []
  let windowWarned = false
  const warned = { half: false, high: false }

  function configure(opts: CycleProtectionOptions): void {
    if (typeof opts.enabled === 'boolean') {
      enabled = opts.enabled
    }
    if (opts.enabled === false || opts.enableWindowWarning === false) {
      windowUsage = []
      windowWarned = false
    }
    options = { ...options, ...opts }
  }

  function endFlush(used: number): void {
    if (!enabled || !options.enableWindowWarning) return
    const budget = configuredEffectRunLimit()
    const windowSize = boundedInteger(
      options.windowSize,
      1,
      CYCLE_PROTECTION_HARD_LIMITS.windowSize,
    )
    const highUsageRatio = boundedRatio(options.highUsageRatio, defaultUsageRatio)
    const entry = { used, budget }
    windowUsage.push(entry)
    if (windowUsage.length > windowSize) {
      windowUsage.shift()
    }
    const sustained =
      windowUsage.length >= windowSize &&
      windowUsage.every(item => item.budget > 0 && item.used / item.budget >= highUsageRatio)
    if (!sustained) {
      windowWarned = false
    } else if (!windowWarned) {
      windowWarned = true
      reportCycle('high-usage-window', {
        windowSize,
        ratio: highUsageRatio,
      })
    }
  }

  const configuredEffectRunLimit = (): number => {
    return Math.min(
      boundedInteger(options.maxFlushCyclesPerMicrotask, 0, HardLimit.EffectRuns),
      boundedInteger(options.maxEffectRunsPerFlush, 0, HardLimit.EffectRuns),
    )
  }

  return {
    configure,
    beginFlush() {
      warned.half = false
      warned.high = false
    },
    endFlush,
    effectLimit(next: number) {
      if (!enabled) return HardLimit.EffectRuns
      const limit = configuredEffectRunLimit()
      if (isDev && options.enableBackoffWarning) {
        warnAboutEffectLimit(next, limit, options.backoffWarningRatio, warned)
      }
      return limit
    },
    rootLimit() {
      return enabled
        ? boundedInteger(options.maxRootReentrantDepth, 0, HardLimit.RootDepth)
        : HardLimit.RootDepth
    },
    effectExceeded(next: number, limit: number) {
      if (options.devMode) {
        throw new Error(
          `[fict] cycle protection triggered: flush-budget-exceeded` +
            `\n  - Effect runs: ${next} for one effect, Limit: ${limit}` +
            `\n  - This indicates a reactive cycle where effects keep triggering each other.` +
            `\n  - Check for patterns like: createEffect(() => { signal(); signal(newValue); })`,
        )
      }
    },
    depthExceeded(depth: number, limit: number) {
      if (options.devMode) {
        throw new Error(
          `[fict] cycle protection triggered: root-reentry` +
            `\n  - Re-entry depth: ${depth}, Max allowed: ${limit}` +
            `\n  - This indicates recursive render() or component initialization.` +
            `\n  - Check for components that trigger re-renders during their own render phase.`,
        )
      }
    },
  }
}

function warnAboutEffectLimit(
  next: number,
  limit: number,
  ratioLimit: number,
  warned: { half: boolean; high: boolean },
): void {
  const ratio = next / limit
  const backoffRatio = ratioLimit ?? 0.5

  if (!warned.half && ratio >= backoffRatio && ratio < backoffRatio + 0.25) {
    warned.half = true
    console.warn(
      `[fict] cycle guard: approaching effect limit (${Math.round(ratio * 100)}% of budget used)\n` +
        `  - Current: ${next} executions of one effect, Limit: ${limit}\n` +
        `  - Tip: Check for effects that trigger other effects in a loop.\n` +
        `  - Common causes: signal updates inside effects that read and write the same signal.`,
    )
  } else if (!warned.high && ratio >= backoffRatio + 0.25 && ratio < 1) {
    warned.high = true
    console.warn(
      `[fict] cycle guard: nearing effect limit (${Math.round(ratio * 100)}% of budget used)\n` +
        `  - Current: ${next} executions of one effect, Limit: ${limit}\n` +
        `  - Warning: Consider breaking the reactive dependency cycle.\n` +
        `  - Debug: Use browser devtools to identify the recursive effect chain.`,
    )
  }
}

// Only scheduled effects need counters. A new generation invalidates all old
// counts without keeping effects alive or rebuilding a map on every flush.
export interface EffectRunCounter {
  guardGeneration?: number
  guardRuns?: number
}
const anonymousEffect: EffectRunCounter = {}
let guardGeneration = 0
// Peak repeated executions of one effect, not the breadth of an acyclic graph.
let effectRunsThisFlush = 0
let rootDepth = new WeakMap<object, number>()
let warnedRoots: WeakSet<object> | undefined
let flushWarned = false

function setCycleProtectionOptions(opts: CycleProtectionOptions): void {
  diagnostics ??= createDiagnostics()
  diagnostics.configure(opts)
}

function resetCycleProtectionStateForTests(): void {
  diagnostics = isDev ? createDiagnostics() : undefined
  clearEffectRuns()
  rootDepth = new WeakMap<object, number>()
  warnedRoots = undefined
  flushWarned = false
}

function clearEffectRuns(): void {
  guardGeneration++
  effectRunsThisFlush = 0
}

function beginFlushGuard(): void {
  clearEffectRuns()
  flushWarned = false
  diagnostics?.beginFlush()
}

function beforeEffectRunGuard(effect: EffectRunCounter = anonymousEffect): boolean {
  const next = effect.guardGeneration === guardGeneration ? effect.guardRuns! + 1 : 1
  effect.guardGeneration = guardGeneration
  effect.guardRuns = next
  effectRunsThisFlush = Math.max(effectRunsThisFlush, next)
  // Even if diagnostics are configured mid-flush, previous runs still count.
  const limit = diagnostics?.effectLimit(next) ?? HardLimit.EffectRuns
  if (next > limit) {
    diagnostics?.effectExceeded(next, limit)
    if (!flushWarned) {
      flushWarned = true
      reportCycle('flush-budget-exceeded', {
        effectRuns: next,
        limit,
        hardLimit: limit === HardLimit.EffectRuns,
      })
    }
    return false
  }
  return true
}

function endFlushGuard(): void {
  const peak = effectRunsThisFlush
  clearEffectRuns()
  diagnostics?.endFlush(peak)
}

function enterRootGuard(root: object): boolean {
  const depth = (rootDepth.get(root) ?? 0) + 1
  const limit = diagnostics?.rootLimit() ?? HardLimit.RootDepth
  if (depth > limit) {
    diagnostics?.depthExceeded(depth, limit)
    warnedRoots ??= new WeakSet()
    if (!warnedRoots.has(root)) {
      warnedRoots.add(root)
      reportCycle('root-reentry', {
        depth,
        limit,
        hardLimit: limit === HardLimit.RootDepth,
      })
    }
    return false
  }
  rootDepth.set(root, depth)
  return true
}

function exitRootGuard(root: object): void {
  const depth = rootDepth.get(root)
  if (depth === undefined) return
  if (depth <= 1) {
    rootDepth.delete(root)
    warnedRoots?.delete(root)
  } else {
    rootDepth.set(root, depth - 1)
  }
}

const boundedInteger = (value: number, minimum: number, maximum: number): number => {
  if (!Number.isFinite(value)) return maximum
  return Math.min(maximum, Math.max(minimum, Math.floor(value)))
}

const boundedRatio = (value: number, fallback: number): number =>
  Number.isFinite(value) ? Math.min(1, Math.max(0, value)) : fallback

const reportCycle = (
  reason: string,
  detail: Record<string, unknown> | undefined = undefined,
): void => {
  reportDevtoolsCycle(reason, detail)
  try {
    console.warn(`[fict] cycle protection triggered: ${reason}`, detail ?? '')
  } catch {
    // Console shims must never weaken the hard guard.
  }
}

export {
  setCycleProtectionOptions,
  resetCycleProtectionStateForTests,
  beginFlushGuard,
  beforeEffectRunGuard,
  endFlushGuard,
  enterRootGuard,
  exitRootGuard,
}
