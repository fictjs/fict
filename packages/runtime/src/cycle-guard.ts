import { reportDevtoolsCycle } from './devtools'

// Keep the development-only warning text behind a build-time condition.
// Production can still enable limits and opt into throwing on a guard trip.
const warnBackoff = (
  typeof __DEV__ !== 'undefined'
    ? __DEV__
    : typeof process !== 'undefined' && process.env?.NODE_ENV !== 'production'
)
  ? warnAboutEffectLimit
  : undefined
const isDev = warnBackoff !== undefined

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
  WindowSize = 100,
}

/** Non-disableable ceilings that keep production from spinning indefinitely. */
export const CYCLE_PROTECTION_HARD_LIMITS = /* @__PURE__ */ Object.freeze({
  effectRunsPerFlush: HardLimit.EffectRuns,
  rootReentrantDepth: HardLimit.RootDepth,
  windowSize: HardLimit.WindowSize,
})

const defaultOptions: Required<CycleProtectionOptions> = {
  // Configurable diagnostics remain DX-first. The hard tier below is always active.
  enabled: isDev,
  maxFlushCyclesPerMicrotask: 10_000,
  maxEffectRunsPerFlush: 20_000,
  windowSize: 5,
  highUsageRatio: 0.8,
  maxRootReentrantDepth: 10,
  enableWindowWarning: true,
  devMode: isDev,
  // Backoff warning options
  enableBackoffWarning: isDev,
  backoffWarningRatio: 0.5,
}

// Production bundles that never configure diagnostics can omit their messages
// and defaults. Keep the hard ceilings and observer notifications unconditional.
let enabled = isDev
let throwOnCycle = isDev
let options = defaultOptions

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
let windowUsage: CycleWindowEntry[] = []
let rootDepth = new WeakMap<object, number>()
let warnedRoots: WeakSet<object> | undefined
let flushWarned = false
let windowWarned = false
// Backoff warning state
let backoffWarned50 = false
let backoffWarned75 = false

function setCycleProtectionOptions(opts: CycleProtectionOptions): void {
  if (typeof opts.enabled === 'boolean') {
    enabled = opts.enabled
  }
  if (opts.enabled === false || opts.enableWindowWarning === false) {
    windowUsage = []
    windowWarned = false
  }
  options = { ...options, ...opts }
  throwOnCycle = options.devMode
}

function resetCycleProtectionStateForTests(): void {
  options = defaultOptions
  throwOnCycle = defaultOptions.devMode
  enabled = defaultOptions.enabled
  clearEffectRuns()
  windowUsage = []
  rootDepth = new WeakMap<object, number>()
  warnedRoots = undefined
  flushWarned = false
  windowWarned = false
  // Reset backoff state
  backoffWarned50 = false
  backoffWarned75 = false
}

function clearEffectRuns(): void {
  guardGeneration++
  effectRunsThisFlush = 0
}

function beginFlushGuard(): void {
  clearEffectRuns()
  flushWarned = false
  // Reset backoff state for new flush
  backoffWarned50 = false
  backoffWarned75 = false
}

function warnAboutEffectLimit(next: number, limit: number): void {
  const ratio = next / limit
  const backoffRatio = options.backoffWarningRatio ?? 0.5

  if (!backoffWarned50 && ratio >= backoffRatio && ratio < backoffRatio + 0.25) {
    backoffWarned50 = true
    console.warn(
      `[fict] cycle guard: approaching effect limit (${Math.round(ratio * 100)}% of budget used)\n` +
        `  - Current: ${next} executions of one effect, Limit: ${limit}\n` +
        `  - Tip: Check for effects that trigger other effects in a loop.\n` +
        `  - Common causes: signal updates inside effects that read and write the same signal.`,
    )
  } else if (!backoffWarned75 && ratio >= backoffRatio + 0.25 && ratio < 1) {
    backoffWarned75 = true
    console.warn(
      `[fict] cycle guard: nearing effect limit (${Math.round(ratio * 100)}% of budget used)\n` +
        `  - Current: ${next} executions of one effect, Limit: ${limit}\n` +
        `  - Warning: Consider breaking the reactive dependency cycle.\n` +
        `  - Debug: Use browser devtools to identify the recursive effect chain.`,
    )
  }
}

function beforeEffectRunGuard(effect: EffectRunCounter = anonymousEffect): boolean {
  const next = effect.guardGeneration === guardGeneration ? effect.guardRuns! + 1 : 1
  effect.guardGeneration = guardGeneration
  effect.guardRuns = next
  effectRunsThisFlush = Math.max(effectRunsThisFlush, next)
  // Check at the call site so builds with no configurable guard can
  // omit option handling while still enforcing the hard limits.
  const limit = enabled ? configuredEffectRunLimit() : HardLimit.EffectRuns

  if (enabled && options.enableBackoffWarning) warnBackoff?.(next, limit)

  if (next > limit) {
    const message = `[fict] cycle protection triggered: flush-budget-exceeded`
    if (throwOnCycle) {
      throw new Error(
        message +
          `\n  - Effect runs: ${next} for one effect, Limit: ${limit}` +
          `\n  - This indicates a reactive cycle where effects keep triggering each other.` +
          `\n  - Check for patterns like: createEffect(() => { signal(); signal(newValue); })`,
      )
    }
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
  if (enabled) recordWindowUsage(peak, configuredEffectRunLimit())
}

function enterRootGuard(root: object): boolean {
  const depth = (rootDepth.get(root) ?? 0) + 1
  const limit = enabled
    ? boundedInteger(options.maxRootReentrantDepth, 0, HardLimit.RootDepth)
    : HardLimit.RootDepth
  if (depth > limit) {
    const message = `[fict] cycle protection triggered: root-reentry`
    if (throwOnCycle) {
      throw new Error(
        message +
          `\n  - Re-entry depth: ${depth}, Max allowed: ${limit}` +
          `\n  - This indicates recursive render() or component initialization.` +
          `\n  - Check for components that trigger re-renders during their own render phase.`,
      )
    }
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

const recordWindowUsage = (used: number, budget: number): void => {
  if (!options.enableWindowWarning) return
  const windowSize = boundedInteger(options.windowSize, 1, HardLimit.WindowSize)
  const highUsageRatio = boundedRatio(options.highUsageRatio, defaultOptions.highUsageRatio)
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
