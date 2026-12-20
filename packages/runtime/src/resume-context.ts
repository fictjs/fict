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

// Each SSR or resumability entry point (including session carriers) installs
// this factory before exposing its mode. Its absence rules out both modes.
// Once installed it stays available, so always sample the current session
// again when rendering, including after a nested session has returned.
export let createScopeHost: typeof createResumableHost | undefined

export function setScopeHostFactory(create: typeof createResumableHost): void {
  createScopeHost = create
}

let resumableEnabled = false
let defaultSSRSession: FictSSRSession | undefined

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
  componentMetaRegistry.set(component, meta)
}

export function __fictGetComponentMeta(component: unknown): ComponentMeta | undefined {
  if (!isComponentMetaTarget(component)) return undefined
  return (
    componentMetaRegistry.get(component) ?? (component as { __fictMeta?: ComponentMeta }).__fictMeta
  )
}
