import { currentRoot, type RootContext } from './lifecycle'
import {
  installSessionReaders,
  runDirectly,
  type SSRTaskRunner,
  type FictSSRSession,
  type FictSSRSessionCarrier,
} from './ssr-current'
import { enableBoundaryStreams } from './ssr-stream'

export {
  __fictGetCurrentSSRSession,
  type FictSSRSession,
  type FictSSRSessionCarrier,
} from './ssr-current'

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

let currentSession: FictSSRSession | null = null
const carrierRegistrations: {
  carrier: FictSSRSessionCarrier
  active: boolean
}[] = []
let sessionCarrier: FictSSRSessionCarrier | null = null
let activeSSRSessionCount = 0

// Edge runtimes have no carrier. An effect that runs again for an async result
// is then outside the session of its request, but not outside its render root.
const rootSessions = new WeakMap<RootContext, FictSSRSession>()

function installSessionSupport(): void {
  installSessionReaders(readSession, captureSession, bindRoot)
  enableBoundaryStreams()
}

function explicitSession(): FictSSRSession | null {
  return sessionCarrier?.getStore() ?? currentSession
}

function readSession(): FictSSRSession | null {
  const session = explicitSession()
  if (session) return session
  let root = currentRoot
  while (root?.parent) root = root.parent
  return (root && rootSessions.get(root)) ?? null
}

function bindRoot(root: RootContext): void {
  const session = explicitSession()
  if (session) rootSessions.set(root, session)
}

function captureSession(): SSRTaskRunner {
  const session = readSession()
  return session ? fn => runWithSSRSession(session, fn) : runDirectly
}

export function runWithSSRSession<T>(session: FictSSRSession, fn: () => T): T {
  installSessionSupport()
  const release = __fictRetainSSRSession()

  let result: T
  try {
    result = sessionCarrier ? sessionCarrier.run(session, fn) : runWithSessionStack(session, fn)
  } catch (error) {
    release()
    throw error
  }

  let asynchronous: boolean
  try {
    asynchronous = isPromiseLike(result)
  } catch (error) {
    release()
    throw error
  }

  if (asynchronous) {
    // Return the tracked promise so an ignored rejection keeps the platform's
    // normal unhandled-rejection behavior. Async callers must not rely on
    // promise identity; the internal helper only preserves the settled value.
    return Promise.resolve(result).then(
      value => {
        release()
        return value
      },
      error => {
        release()
        throw error
      },
    ) as T
  } else {
    release()
  }

  return result
}

function runWithSessionStack<T>(session: FictSSRSession, fn: () => T): T {
  // The fallback is synchronous. The caller's frame keeps the previous session.
  const previous = currentSession
  currentSession = session
  try {
    return fn()
  } finally {
    currentSession = previous
  }
}

export function installSSRSessionCarrier(carrier: FictSSRSessionCarrier): () => void {
  installSessionSupport()
  const registration = { carrier, active: true }
  carrierRegistrations.push(registration)
  sessionCarrier = carrier
  let restored = false

  return () => {
    if (restored) return
    restored = true
    registration.active = false
    while (carrierRegistrations[carrierRegistrations.length - 1]?.active === false) {
      carrierRegistrations.pop()
    }
    sessionCarrier = carrierRegistrations[carrierRegistrations.length - 1]?.carrier ?? null
  }
}

export function __fictRetainSSRSession(): () => void {
  activeSSRSessionCount += 1
  let released = false

  return () => {
    if (released) return
    released = true
    activeSSRSessionCount = Math.max(0, activeSSRSessionCount - 1)
  }
}

export function __fictIsSSRSessionActive(): boolean {
  return activeSSRSessionCount > 0
}

export function __fictResetSSRSession(session: FictSSRSession): void {
  session.captureScopes = false
  session.scopeCounter = 0
  session.scopeIdentifierPrefix = ''
  session.scopeRegistry = new Map()
  session.boundaryScopes = new Map()
  session.snapshotState = null
  session.streamHooks = null
  session.boundaryStack.length = 0
  session.manifest = undefined
}

function isPromiseLike(value: unknown): value is PromiseLike<unknown> {
  return (
    (typeof value === 'object' || typeof value === 'function') &&
    value !== null &&
    typeof (value as PromiseLike<unknown>).then === 'function'
  )
}
