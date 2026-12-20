import type { createResumableHost } from './resumable-host'
import type { ResumedScopeEntry } from './resume'
import {
  __fictCreateSSRSession,
  __fictGetCurrentSSRSession,
  type FictSSRSession,
} from './ssr-current'

export interface ComponentMeta {
  id?: string
  resume?: string
}

// Each SSR or resumability entry point (including session carriers) installs
// the host operations before exposing its mode. Store only functions so each
// render observes its own session, even after a nested render throws.
export let scopeHost:
  | {
      create: typeof createResumableHost
      isSSR: typeof __fictIsSSR
      isResumable: typeof __fictIsResumable
    }
  | undefined

export function setScopeHostFactory(create: typeof createResumableHost): void {
  if (scopeHost?.create !== create) {
    scopeHost = { create, isSSR: __fictIsSSR, isResumable: __fictIsResumable }
  }
}

let resumableEnabled = false
let defaultSSRSession: FictSSRSession | undefined

// Reading legacy metadata and registering teardown on an ordinary client
// element need neither of the resumability registries.
export let resumedScopeHosts: WeakMap<Element, ResumedScopeEntry> | undefined
let componentMetaRegistry: WeakMap<object, ComponentMeta> | undefined

export function setResumableEnabled(enabled: boolean): void {
  resumableEnabled = enabled
}

export function registerResumedScopeHost(entry: ResumedScopeEntry): void {
  ;(resumedScopeHosts ??= new WeakMap()).set(entry.host, entry)
}

export function __fictRegisterResumedScopeTeardown(
  host: Element,
  teardown: () => void,
): () => void {
  return resumedScopeHosts?.get(host)?.registerTeardown(teardown) ?? teardown
}

export function getSSRSession(): FictSSRSession {
  return __fictGetCurrentSSRSession() ?? (defaultSSRSession ??= __fictCreateSSRSession())
}

// Client rendering checks the mode without needing scope or boundary registries.
export function __fictIsResumable(): boolean {
  const session = __fictGetCurrentSSRSession() ?? defaultSSRSession
  return session?.ssrEnabled ? session.captureScopes : resumableEnabled
}

export function __fictIsSSR(): boolean {
  return (__fictGetCurrentSSRSession() ?? defaultSSRSession)?.ssrEnabled ?? false
}

function isComponentMetaTarget(value: unknown): value is object {
  return (typeof value === 'object' && value !== null) || typeof value === 'function'
}

export function __fictSetComponentMeta(component: unknown, meta: ComponentMeta): void {
  if (!isComponentMetaTarget(component)) return
  ;(componentMetaRegistry ??= new WeakMap()).set(component, meta)
}

export function __fictGetComponentMeta(component: unknown): ComponentMeta | undefined {
  if (!isComponentMetaTarget(component)) return undefined
  return (
    componentMetaRegistry?.get(component) ??
    (component as { __fictMeta?: ComponentMeta }).__fictMeta
  )
}
