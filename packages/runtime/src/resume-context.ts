import type { createResumableHost } from './resumable-host'
import type { ResumedScopeEntry } from './resume'

export interface ComponentMeta {
  id?: string
  resume?: string
}

// Each SSR or resumability entry point (including session carriers) installs
// the host operations before exposing its mode. Store only functions so each
// render observes its own session, even after a nested render throws.
interface ScopeHost {
  create: typeof createResumableHost
  /** Mark the nodes of a compiled fragment in server output. */
  fragment(instance: Node): Node
  isSSR(): boolean
  isResumable(): boolean
}

export let scopeHost: ScopeHost | undefined

export function setScopeHostFactory(host: ScopeHost): void {
  scopeHost = host
}

// Reading legacy metadata and registering teardown on an ordinary client
// element need neither of the resumability registries.
export let resumedScopeHosts: WeakMap<Element, ResumedScopeEntry> | undefined
let componentMetaRegistry: WeakMap<object, ComponentMeta> | undefined

export function registerResumedScopeHost(entry: ResumedScopeEntry): void {
  ;(resumedScopeHosts ??= new WeakMap()).set(entry.host, entry)
}

export function __fictRegisterResumedScopeTeardown(
  host: Element,
  teardown: () => void,
): () => void {
  return resumedScopeHosts?.get(host)?.registerTeardown(teardown) ?? teardown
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
