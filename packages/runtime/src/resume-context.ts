import type { createResumableHost } from './resumable-host'
import type { ResumedScopeEntry } from './resume'
import {
  __fictCreateSSRSession,
  __fictGetCurrentSSRSession,
  type FictSSRSession,
} from './ssr-session'

export interface ComponentMeta {
  id?: string
  resume?: string
}

// Only SSR and explicit resumability entry points need to construct
// scope hosts. Keeping this reference unset lets client bundles drop
// registration and the foreign-content parser checks together.
export let createScopeHost: typeof createResumableHost | undefined

export function setScopeHostFactory(create: typeof createResumableHost): void {
  createScopeHost = create
}

let resumableEnabled = false
const defaultSSRSession = __fictCreateSSRSession()

export const resumedScopeHosts = new WeakMap<Element, ResumedScopeEntry>()
const componentMetaRegistry = new WeakMap<object, ComponentMeta>()

export function setResumableEnabled(enabled: boolean): void {
  resumableEnabled = enabled
}

export function __fictRegisterResumedScopeTeardown(
  host: Element,
  teardown: () => void,
): () => void {
  return resumedScopeHosts.get(host)?.registerTeardown(teardown) ?? teardown
}

export function getSSRSession(): FictSSRSession {
  return __fictGetCurrentSSRSession() ?? defaultSSRSession
}

export function __fictIsResumable(): boolean {
  const session = getSSRSession()
  return session.ssrEnabled ? session.captureScopes : resumableEnabled
}

export function __fictIsSSR(): boolean {
  return getSSRSession().ssrEnabled
}

function isComponentMetaTarget(value: unknown): value is object {
  return (typeof value === 'object' && value !== null) || typeof value === 'function'
}

export function __fictSetComponentMeta(component: unknown, meta: ComponentMeta): void {
  if (!isComponentMetaTarget(component)) return
  componentMetaRegistry.set(component, meta)
}

export function __fictGetComponentMeta(component: unknown): ComponentMeta | undefined {
  if (!isComponentMetaTarget(component)) return undefined
  return (
    componentMetaRegistry.get(component) ?? (component as { __fictMeta?: ComponentMeta }).__fictMeta
  )
}
