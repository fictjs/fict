import type { RootContext } from './lifecycle'

export interface FictSSRSession {
  ssrEnabled: boolean
  captureScopes: boolean
  scopeCounter: number
  scopeIdentifierPrefix: string
  scopeRegistry: Map<string, unknown>
  boundaryScopes: Map<string, Set<string>>
  snapshotState: unknown | null
  streamHooks: unknown | null
  boundaryStack: string[]
  manifest?: Record<string, string> | undefined
}

export interface FictSSRSessionCarrier {
  getStore(): FictSSRSession | undefined
  run<T>(session: FictSSRSession, fn: () => T): T
}

// Suspense can run client callbacks directly. Only an explicit session
// or carrier needs a captured runner and the server's session stack.
export type SSRTaskRunner = <T>(fn: () => T) => T
export const runDirectly: SSRTaskRunner = fn => fn()

type ReadSession = () => FictSSRSession | null
let reader: ReadSession | undefined

export function __fictGetCurrentSSRSession(): FictSSRSession | null {
  return reader?.() ?? null
}

export let captureSSRSession: () => SSRTaskRunner = () => runDirectly
export let bindSSRRoot: ((root: RootContext) => void) | undefined

// Install the operations, never a particular request or carrier. A captured
// task must also work after its original carrier has been removed.
export function installSessionReaders(
  read: ReadSession,
  capture: () => SSRTaskRunner,
  bind: (root: RootContext) => void,
): void {
  if (reader) return
  reader = read
  captureSSRSession = capture
  bindSSRRoot = bind
}
