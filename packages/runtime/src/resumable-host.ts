import { isDocumentFragmentLike } from './dom-guards'
import {
  type ElementNamespaceContext,
  type RenderNamespaceContext as NamespaceContext,
  HTML_NS,
  MATHML_NS,
  SVG_NS,
  resolveChildNamespace,
  resolveNamespace,
} from './dom-namespace'
import type { HookContext } from './hooks'
import { SLOT_END, SLOT_START } from './hydration-claims'
import { registerRootCleanup } from './lifecycle'
import { scopeHost, setScopeHostFactory, type ComponentMeta } from './resume-context'
import {
  __fictCreateSSRSession,
  __fictGetCurrentSSRSession,
  type FictSSRSession,
} from './ssr-session'
import { __fictGetCurrentSSRBoundary } from './ssr-stream'
import type { DOMElement, FictNode } from './types'

// Ordinary clients need the live host lookup, but only the host installer
// needs mode switches or the factory for a default server session.
let resumableEnabled = false
let defaultSSRSession: FictSSRSession | undefined

export function setResumableEnabled(enabled: boolean): void {
  resumableEnabled = enabled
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

// The markers of a fragment template have no names. Keep them apart from the
// markers of the template around it, and its text apart from the text next to it.
function markFragment(instance: Node): Node {
  if (__fictIsSSR()) {
    const owner = instance.ownerDocument!
    instance.insertBefore(owner.createComment(SLOT_START), instance.firstChild)
    instance.appendChild(owner.createComment(SLOT_END))
  }
  return instance
}

const serverControlledFields = new WeakSet<Element>()

function setSSRProperty(el: Element, key: string, value: unknown): boolean {
  if (!__fictIsSSR() || el.namespaceURI !== HTML_NS) return false
  const tag = el.localName
  if (tag === 'input' || tag === 'textarea') {
    if (key === 'value') serverControlledFields.add(el)
    if (key === 'defaultValue') {
      if (!serverControlledFields.has(el)) {
        if (tag === 'input') el.setAttribute('value', String(value ?? ''))
        else el.textContent = String(value ?? '')
      }
      return true
    }
  }
  let attribute: string | undefined
  if (tag === 'input' && (key === 'checked' || key === 'defaultChecked')) {
    attribute = 'checked'
  } else if (tag === 'option' && (key === 'selected' || key === 'defaultSelected')) {
    attribute = 'selected'
  } else if ((tag === 'video' || tag === 'audio') && (key === 'muted' || key === 'defaultMuted')) {
    attribute = 'muted'
  } else if ((tag === 'input' || tag === 'textarea') && key === 'readOnly') {
    attribute = 'readonly'
  } else if ((tag === 'input' || tag === 'select') && key === 'multiple') {
    attribute = 'multiple'
  }
  if (!attribute) return false
  if (tag !== 'option') (el as unknown as Record<string, unknown>)[key] = value
  if (value) el.setAttribute(attribute, '')
  else el.removeAttribute(attribute)
  return true
}

function wrapSSRComponent(ownerDocument: Document, content: DOMElement): DOMElement {
  if (!__fictIsSSR()) return content
  const range = ownerDocument.createDocumentFragment()
  range.append(
    ownerDocument.createComment('fict:component-start'),
    content,
    ownerDocument.createComment('fict:component-end'),
  )
  return range as DOMElement
}

function wrapSSRFailed(ownerDocument: Document, view: FictNode): FictNode {
  return __fictIsSSR() ? [ownerDocument.createComment('fict:failed'), view] : view
}

function createSSRChildStart(ownerDocument: Document): Comment | undefined {
  return __fictIsSSR() ? ownerDocument.createComment('fict:child-start') : undefined
}

export function installScopeHost(): void {
  if (scopeHost?.create !== createResumableHost) {
    setScopeHostFactory({
      create: createResumableHost,
      fragment: markFragment,
      setProperty: setSSRProperty,
      wrapComponent: wrapSSRComponent,
      wrapFailed: wrapSSRFailed,
      childStart: createSSRChildStart,
      isSSR: __fictIsSSR,
      isResumable: __fictIsResumable,
    })
  }
}

const FOREIGN_CONTENT_HTML_BREAKOUT_TAGS = /* @__PURE__ */ new Set([
  'b',
  'big',
  'blockquote',
  'body',
  'br',
  'center',
  'code',
  'dd',
  'div',
  'dl',
  'dt',
  'em',
  'embed',
  'h1',
  'h2',
  'h3',
  'h4',
  'h5',
  'h6',
  'head',
  'hr',
  'i',
  'img',
  'li',
  'listing',
  'menu',
  'meta',
  'nobr',
  'ol',
  'p',
  'pre',
  'ruby',
  's',
  'small',
  'span',
  'strong',
  'strike',
  'sub',
  'sup',
  'table',
  'tt',
  'u',
  'ul',
  'var',
])

function getDirectElementRoots(node: Node): Element[] {
  const roots = node.nodeType === 11 ? Array.from(node.childNodes) : [node]
  return roots.filter((root): root is Element => root.nodeType === 1)
}

function getElementNamespaceContext(element: Element): ElementNamespaceContext | null {
  if (element.namespaceURI === SVG_NS) return 'svg'
  if (element.namespaceURI === MATHML_NS) return 'mathml'
  if (element.namespaceURI === null || element.namespaceURI === HTML_NS) return 'html'
  return null
}

function describeElementNamespace(
  namespace: ElementNamespaceContext | null,
  element?: Element,
): string {
  if (namespace === 'svg') return 'the SVG namespace'
  if (namespace === 'mathml') return 'the MathML namespace'
  if (namespace === 'html') return 'the HTML namespace'
  return `foreign namespace ${JSON.stringify(element?.namespaceURI ?? '<unknown>')}`
}

function resolveBrowserParsedRootNamespace(
  root: Element,
  physicalHostChildNamespace: NamespaceContext,
): { namespace: ElementNamespaceContext; leavesHost: boolean } {
  const tagName = root.localName.toLowerCase()
  const isForeignContext =
    physicalHostChildNamespace === 'svg' || physicalHostChildNamespace === 'mathml'
  const breaksOut =
    isForeignContext &&
    (FOREIGN_CONTENT_HTML_BREAKOUT_TAGS.has(tagName) ||
      (tagName === 'font' &&
        (root.hasAttribute('color') || root.hasAttribute('face') || root.hasAttribute('size'))))
  if (breaksOut) return { namespace: 'html', leavesHost: true }
  return {
    namespace: resolveNamespace(tagName, physicalHostChildNamespace),
    leavesHost: false,
  }
}

function assertResumableHostPreservesRootNamespaces(
  content: Node,
  physicalHostChildNamespace: NamespaceContext,
  componentType: string,
): void {
  for (const root of getDirectElementRoots(content)) {
    const actualNamespace = getElementNamespaceContext(root)
    const reparsed = resolveBrowserParsedRootNamespace(root, physicalHostChildNamespace)
    if (!reparsed.leavesHost && actualNamespace === reparsed.namespace) continue

    const parserEffect = reparsed.leavesHost
      ? `the HTML parser would exit foreign content, recreate it in ${describeElementNamespace(reparsed.namespace)}, and move it outside the host`
      : `the physical host would make an HTML parser recreate it in ${describeElementNamespace(reparsed.namespace)}`

    throw new Error(
      `[fict] Cannot create resumable <fict-host> for component ${JSON.stringify(componentType)} around direct <${root.localName}>. ` +
        `The logical component call-site creates that root in ${describeElementNamespace(actualNamespace, root)}, ` +
        `but ${parserEffect}. ` +
        'An element wrapper cannot preserve transparent component namespace semantics here. ' +
        'Range-based scope anchors (range-v3) are required for this resumable boundary.',
    )
  }
}

export function createResumableHost(
  content: DOMElement,
  namespace: NamespaceContext,
  ownerDocument: Document,
  ctx: HookContext,
  componentType: string,
  rawProps: Record<string, unknown>,
  componentMeta: ComponentMeta | undefined,
): DOMElement {
  // The caller creates the roots in the logical call-site namespace.
  const hostNamespace = resolveNamespace('fict-host', namespace)
  const host =
    hostNamespace === 'svg'
      ? ownerDocument.createElementNS(SVG_NS, 'fict-host')
      : hostNamespace === 'mathml'
        ? ownerDocument.createElementNS(MATHML_NS, 'fict-host')
        : ownerDocument.createElement('fict-host')
  const physicalHostChildNamespace = resolveChildNamespace(hostNamespace, host)
  assertResumableHostPreservesRootNamespaces(content, physicalHostChildNamespace, componentType)
  host.setAttribute('data-fict-host', '')
  if (hostNamespace === 'html' && (host as HTMLElement).style) {
    ;(host as HTMLElement).style.display = 'contents'
  }
  __fictRegisterScope(ctx, host, componentType, rawProps)
  if (componentMeta?.resume) {
    host.setAttribute('data-fict-h', componentMeta.resume)
  }
  if (isDocumentFragmentLike(content, ownerDocument)) {
    host.append(...Array.from(content.childNodes))
  } else {
    host.appendChild(content)
  }
  return host as DOMElement
}

export interface ScopeRecord {
  id: string
  ctx: HookContext
  host: Element
  boundaryId?: string
  type?: string
  props?: Record<string, unknown>
}

export function getScopeRegistry(): Map<string, ScopeRecord> {
  return getSSRSession().scopeRegistry as Map<string, ScopeRecord>
}

function getBoundaryScopes(): Map<string, Set<string>> {
  return getSSRSession().boundaryScopes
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
