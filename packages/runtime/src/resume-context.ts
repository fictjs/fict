import type { HookContext } from './hooks'
import { registerRootCleanup } from './lifecycle'
import type { ResumedScopeEntry } from './resume'
import {
  __fictCreateSSRSession,
  __fictGetCurrentSSRSession,
  type FictSSRSession,
} from './ssr-session'
import { __fictGetCurrentSSRBoundary } from './ssr-stream'

// The DOM and resume entries share these registries. Keep snapshot codecs and
// scope reconciliation on the resume side of this module boundary.
export interface ScopeRecord {
  id: string
  ctx: HookContext
  host: Element
  boundaryId?: string
  type?: string
  props?: Record<string, unknown>
}

export interface ComponentMeta {
  id?: string
  resume?: string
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

export function getScopeRegistry(): Map<string, ScopeRecord> {
  return getSSRSession().scopeRegistry as Map<string, ScopeRecord>
}

function getBoundaryScopes(): Map<string, Set<string>> {
  return getSSRSession().boundaryScopes
}

export function __fictIsResumable(): boolean {
  const session = getSSRSession()
  return session.ssrEnabled ? session.captureScopes : resumableEnabled
}

export function __fictIsSSR(): boolean {
  return getSSRSession().ssrEnabled
}

export function __fictSetSSRScopeIdentifierPrefix(prefix: string): void {
  getSSRSession().scopeIdentifierPrefix = prefix
}

export function __fictRegisterScope(
  ctx: HookContext,
  host: Element,
  type?: string,
  props?: Record<string, unknown>,
): string {
  if (!__fictIsResumable()) return ''

  const session = getSSRSession()
  const scopeRegistry = getScopeRegistry()
  const boundaryScopes = getBoundaryScopes()
  const localId = `s${++session.scopeCounter}`
  const id = session.scopeIdentifierPrefix ? `${session.scopeIdentifierPrefix}:${localId}` : localId
  ctx.scopeId = id
  if (type !== undefined) {
    ctx.scopeType = type
  }
  host.setAttribute('data-fict-s', id)
  if (type) {
    host.setAttribute('data-fict-t', type)
  }

  const record: ScopeRecord = { id, ctx, host }
  if (type !== undefined) {
    record.type = type
  }
  if (props !== undefined) {
    record.props = props
  }
  const boundaryId = __fictGetCurrentSSRBoundary()
  if (boundaryId) {
    record.boundaryId = boundaryId
    let scopes = boundaryScopes.get(boundaryId)
    if (!scopes) {
      scopes = new Set()
      boundaryScopes.set(boundaryId, scopes)
    }
    scopes.add(id)
  }
  scopeRegistry.set(id, record)
  registerRootCleanup(() => {
    if (scopeRegistry.get(id) === record) {
      scopeRegistry.delete(id)
    }
    if (record.boundaryId) {
      const scopes = boundaryScopes.get(record.boundaryId)
      scopes?.delete(id)
      if (scopes?.size === 0) {
        boundaryScopes.delete(record.boundaryId)
      }
    }
  })
  return id
}

export function __fictGetScopeRegistry(): Map<string, ScopeRecord> {
  return getScopeRegistry()
}

export function __fictGetScopesForBoundary(boundaryId: string): string[] {
  const scopes = getBoundaryScopes().get(boundaryId)
  if (!scopes) return []
  return Array.from(scopes)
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
