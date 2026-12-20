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

export function __fictCreateSSRSession(): FictSSRSession {
  return {
    ssrEnabled: false,
    captureScopes: false,
    scopeCounter: 0,
    scopeIdentifierPrefix: '',
    scopeRegistry: new Map(),
    boundaryScopes: new Map(),
    snapshotState: null,
    streamHooks: null,
    boundaryStack: [],
    manifest: undefined,
  }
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

// Install the operations, never a particular request or carrier. A captured
// task must also work after its original carrier has been removed.
export function installSessionReaders(read: ReadSession, capture: () => SSRTaskRunner): void {
  if (reader) return
  reader = read
  captureSSRSession = capture
}
