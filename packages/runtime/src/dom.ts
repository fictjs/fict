/**
 * Fict DOM Rendering System
 *
 * This module provides DOM rendering capabilities with reactive bindings.
 * It transforms JSX virtual nodes into actual DOM elements, automatically
 * setting up reactive updates for dynamic values.
 *
 * Key Features:
 * - Reactive text content: `{count}` updates when count changes
 * - Reactive attributes: `disabled={!isValid}` updates reactively
 * - Reactive children: `{show && <Modal />}` handles conditionals
 * - List rendering: `{items.map(...)}` with efficient keyed updates
 */

import { isDev } from './environment'
import { ASYNC_CONSUMER_ERROR, isAsyncPending } from './async-state'
import {
  createTextBinding,
  createAttributeBinding,
  createStyleBinding,
  createClassBinding,
  createChildBinding,
  reactive,
  bindDirectProp,
  bindVNodeProps,
  bindTextContent,
  setElementEvent,
  bindRef,
  isReactive,
  parseDOMEvent,
  setProp,
  assignProp,
  isStandardEventKey,
  type MaybeReactive,
  type BindingHandle,
} from './binding'
import { getSafeDevtoolsHook as getDevtoolsHook, type FictDevtoolsHook } from './devtools'
import { isDocumentFragmentLike, isHTMLElementLike, isNodeLike } from './dom-guards'
import { assertValidDOMElementName } from './dom-names'
import {
  type ElementNamespaceContext,
  type RenderNamespaceContext as NamespaceContext,
  MATHML_NS,
  SVG_NS,
  resolveChildNamespace,
  resolveNamespace,
  resolveParentRenderNamespace,
  svgTagName,
} from './dom-namespace'
import { createRenderBinding } from './effect'
import { __fictPushContext, __fictPopContext, __fictGetCurrentComponentId } from './hooks'
import { isHTMLVoidElement } from './html-void-elements'
import { claims } from './hydration-claims'
import { Fragment } from './jsx'
import {
  allowMount,
  createRootContext,
  deferMount,
  destroyRoot,
  flushDeferredMounts,
  flushOnMount,
  handleSuspend,
  pushRoot,
  popRoot,
  registerRootCleanup,
  currentRoot,
  onMount,
  onCleanup,
  resolveParentOwnerDocument,
  type RootContext,
} from './lifecycle'
import { takeNode, toNodeArray } from './node-ops'
import { prepareChild, preparingElement, preparingOwner } from './prepare-child'
import { createPropsProxy, proxyProps, unwrapProps } from './props'
import { isComponentRenderActive, runComponentRender } from './render-phase'
import {
  scopeHost,
  __fictGetComponentMeta,
  __fictRegisterResumedScopeTeardown,
} from './resume-context'
import { tryRollback } from './rollback'
import { untrack } from './scheduler'
import { syncSelectValue } from './select-value'
import {
  computed,
  isAsyncRejection,
  isTracking,
  registerAsyncRejection,
  withAsyncErrorScope,
} from './signal'
import { bindSSRRoot } from './ssr-current'
import type { DOMElement, FictNode, FictVNode } from './types'
import { vnodePropSource } from './vnode-reconcile'

function createKeyedComponentProps(
  rawProps: Record<string, unknown>,
  key: unknown,
): Record<string, unknown> {
  if (vnodePropSource(rawProps)) {
    return new Proxy(Object.create(null) as Record<string, unknown>, {
      get: (_, prop) => (prop === 'key' ? key : Reflect.get(rawProps, prop)),
      has: (_, prop) => prop === 'key' || prop in rawProps,
      ownKeys: () => [...new Set([...Reflect.ownKeys(rawProps), 'key'])],
      getOwnPropertyDescriptor: (_, prop) =>
        prop === 'key'
          ? { configurable: true, enumerable: true, writable: true, value: key }
          : Object.getOwnPropertyDescriptor(rawProps, prop),
    })
  }
  const descriptors = Object.getOwnPropertyDescriptors(rawProps)
  descriptors.key = { value: key, enumerable: true, configurable: true, writable: true }
  return Object.defineProperties(
    Object.create(Object.getPrototypeOf(rawProps)),
    descriptors,
  ) as Record<string, unknown>
}

// Keep the build flag on the initializer so bundlers can drop the entire
// observer, including the mount callbacks and DOM inspection helpers.
const componentTools = (typeof __DEV__ !== 'undefined' ? __DEV__ : isDev)
  ? { getDevtoolsHook, register: registerComponent }
  : undefined
let nextComponentId = 1

function registerComponent(hook: FictDevtoolsHook, name: string) {
  const parentId = __fictGetCurrentComponentId()
  const id = nextComponentId++
  if (hook.registerComponent) hook.registerComponent(id, name, parentId)
  let elements: HTMLElement[] | undefined
  return {
    id,
    parentId,
    rendered() {
      hook.componentRender?.(id)
      onMount(() => {
        hook.componentMount?.(id, elements)
      })
      onCleanup(() => hook.componentUnmount?.(id))
    },
    annotate(node: Node) {
      elements = collectComponentMountElements(node)
      annotateComponentElements(elements, id, name)
    },
  }
}

type DevtoolsAnnotatedElement = HTMLElement & {
  __fict_component_id__?: number
  __fict_component_name__?: string
}

function collectComponentMountElements(node: Node): HTMLElement[] {
  if (isDocumentFragmentLike(node)) {
    return toNodeArray(node).filter((child): child is HTMLElement =>
      isHTMLElementLike(child, node.ownerDocument),
    )
  }

  if (isHTMLElementLike(node)) {
    // Resumable hosts use display: contents; surface concrete child elements for inspection.
    if (node.hasAttribute('data-fict-host')) {
      const children = Array.from(node.children).filter((child): child is HTMLElement =>
        isHTMLElementLike(child, node.ownerDocument),
      )
      if (children.length > 0) return children
    }
    return [node]
  }

  return []
}

function annotateComponentElements(
  elements: HTMLElement[],
  componentId: number,
  componentName: string,
): void {
  for (const element of elements) {
    element.setAttribute('data-fict-component', componentName)
    element.setAttribute('data-fict-component-id', String(componentId))
    const annotated = element as DevtoolsAnnotatedElement
    annotated.__fict_component_id__ = componentId
    annotated.__fict_component_name__ = componentName
  }
}

// ============================================================================
// Main Render Function
// ============================================================================

export const renderOwners = new WeakMap<HTMLElement, RootContext>()

// Isolate the teardown from render/hydration locals such as the view and
// its initial DOM. A retained handle should own nothing after disposal.
export function createRenderTeardown(
  root: RootContext | undefined,
  container?: HTMLElement,
  hydrating = false,
): () => void {
  return () => {
    if (!root) return
    const owner = root
    const host = container
    root = undefined
    container = undefined
    try {
      destroyRoot(owner)
    } finally {
      // Cleanup may synchronously install a replacement in this container.
      if (host && renderOwners.get(host) === owner) {
        renderOwners.delete(host)
        if (hydrating) host.replaceChildren()
        else host.innerHTML = ''
      }
    }
  }
}

/**
 * Render a Fict view into a container element.
 *
 * @param view - A function that returns the view to render
 * @param container - The DOM container to render into
 * @returns A teardown function to unmount the view
 *
 * @example
 * ```ts
 * const unmount = render(() => <App />, document.getElementById('root')!)
 * // Later: unmount()
 * ```
 */
export function render(view: () => FictNode, container: HTMLElement): () => void {
  return renderView(view, container, createElement)
}

/** @internal The compiler proved that this standalone component returns a DOM
 * template. Pass only that conversion to the shared render transaction. */
export function __fictRenderTemplate(
  view: () => TemplateVNode,
  container: HTMLElement,
): () => void {
  return renderView(view, container, __fictCreateTemplate)
}

/** @internal Each of the first `depth` components returns a fresh unkeyed
 * component VNode. The last returns DOM. Materialize each child after its
 * parent's setup exits, just as the general renderer does. */
export function __fictRenderTemplateChain(depth: number) {
  return (view: () => FictVNode, container: HTMLElement): (() => void) =>
    renderView(view, container, node =>
      createComponent(node, null, resolveOwnerDocument(), templateLevel(depth)),
    )
}

function renderView<T extends FictNode>(
  view: () => T,
  container: HTMLElement,
  materialize: (value: T) => Node,
): () => void {
  const root = createRootContext()
  const mountBoundary = { shouldDefer: deferMount }
  root.mountBoundary = mountBoundary
  root.ownerDocument = container.ownerDocument ?? document
  bindSSRRoot?.(root)
  const prev = pushRoot(root)
  let dom: DOMElement = undefined as unknown as DOMElement
  const teardown = createRenderTeardown(root, container)
  try {
    try {
      untrack(() => {
        const output = view()
        // Keep component lifecycle ownership inside this independent root.
        if (claims?.hydrating()) {
          claims.withHydration(container, () => {
            dom = materialize(output)
          })
        } else {
          dom = materialize(output)
        }
      })
    } finally {
      popRoot(prev)
    }

    renderOwners.set(container, root)
    if (!claims?.hydrating()) {
      container.replaceChildren(dom)
    }
    container.setAttribute('data-fict-fine-grained', '1')

    mountBoundary.shouldDefer = allowMount
    // Roots created after this render cannot be deferred by its one-shot boundary.
    if (root.mountBoundary === mountBoundary) Reflect.deleteProperty(root, 'mountBoundary')
    flushDeferredMounts(mountBoundary)
    flushOnMount(root)

    return teardown
  } catch (error) {
    tryRollback(teardown, undefined)
    throw error
  }
}

// ============================================================================
// Element Creation
// ============================================================================

/**
 * Create a DOM element from a Fict node.
 * This is the main entry point for converting virtual nodes to real DOM.
 *
 * Supports:
 * - Native DOM nodes (passed through)
 * - Null/undefined/false (empty text node)
 * - Arrays (DocumentFragment)
 * - Strings/numbers (text nodes)
 * - Booleans (empty text node)
 * - VNodes (components or HTML elements)
 * - Reactive values (functions returning any of the above)
 */
export function createElement(node: FictNode): DOMElement {
  return createElementWithContext(
    node,
    currentRoot?.renderNamespace ?? null,
    resolveOwnerDocument(),
  )
}

export function createElementInNamespace(node: FictNode, namespace: NamespaceContext): DOMElement {
  return createElementWithContext(node, namespace, resolveOwnerDocument())
}

export function createElementInParentNamespace(node: FictNode, parent: Node): DOMElement {
  const ownerDocument = resolveParentOwnerDocument(parent, resolveOwnerDocument())
  const namespace = resolveParentRenderNamespace(parent, currentRoot?.renderNamespace ?? null)
  return createElementWithContext(node, namespace, ownerDocument)
}

/**
 * @internal Compiler/runtime namespace guard for polymorphic component roots.
 * `beforeInsertion` is `true` for a value that setup or a list keeps for later, `false` for one
 * that setup reads as an element, and `null` in a function whose callers are not known: they can
 * insert something in front of the value while a component or a child is evaluated.
 */
function elementNamespaceMatches(
  tagName: string,
  expectedNamespace: ElementNamespaceContext,
  beforeInsertion?: boolean | null,
): boolean {
  const owner = currentRoot
  // Early JSX values must claim their server DOM in the consumer's insertion scope.
  if (
    (scopeHost?.isSSR() || claims?.active()) &&
    (beforeInsertion ??
      (owner === preparingOwner
        ? !preparingElement
        : beforeInsertion === null && (isComponentRenderActive() || isTracking())))
  )
    return false
  const namespace = owner?.renderNamespace ?? null
  // A root with no inherited DOM context keeps the compiler's standalone
  // intrinsic semantics. Explicit HTML/foreign contexts must be compared.
  return (
    namespace === null || resolveNamespace(tagName.toLowerCase(), namespace) === expectedNamespace
  )
}

export const __fictElementNamespaceMatches = /* @__PURE__ */ Object.assign(
  elementNamespaceMatches,
  {
    prepareChild,
  },
)

export function resolveOwnerDocument(ownerDocument?: Document): Document {
  return ownerDocument ?? currentRoot?.ownerDocument ?? document
}

function createTextNodeWithHydration(value: string, ownerDocument: Document): Text {
  if (!claims?.active()) {
    return ownerDocument.createTextNode(value)
  }
  return claims.claimText(value, () => ownerDocument.createTextNode(value))
}

function createChildFragment(
  children: FictNode,
  namespace: NamespaceContext,
  ownerDocument: Document,
): DocumentFragment {
  const fragment = ownerDocument.createDocumentFragment()
  const append = () => appendChildren(fragment, children, namespace, ownerDocument)
  if (claims?.active()) return claims.hydrateFragment(ownerDocument, append)
  append()
  return fragment
}

function createElementWithContext(
  node: FictNode,
  namespace: NamespaceContext,
  ownerDocument: Document,
  componentHostClaimed = false,
): DOMElement {
  // Already a DOM node - pass through
  if (isNodeLike(node, ownerDocument)) {
    return node
  }

  // Null/undefined/boolean/non-reactive functions render an empty text placeholder.
  if (
    node == null ||
    typeof node === 'boolean' ||
    (typeof node === 'function' && !isReactive(node))
  ) {
    return createTextNodeWithHydration('', ownerDocument)
  }

  // DOM nodes have already returned, including elements with a marker property.
  if (typeof node === 'object' && 'marker' in node) {
    const handle = node as { marker: unknown; dispose?: () => void; flush?: () => void }
    if (typeof handle.dispose === 'function') registerRootCleanup(handle.dispose)
    if (typeof handle.flush === 'function') {
      const runFlush = () => handle.flush?.()
      if (typeof queueMicrotask === 'function') queueMicrotask(runFlush)
      else
        Promise.resolve()
          .then(runFlush)
          .catch(() => undefined)
    }
    return createElementWithContext(handle.marker as FictNode, namespace, ownerDocument)
  }

  // Reactive roots need the same owned lifetime and hydration range as
  // reactive children. An eager read here would freeze their initial value.
  if (typeof node === 'function' || Array.isArray(node)) {
    return createChildFragment(node, namespace, ownerDocument)
  }

  // Primitive values - text node
  if (typeof node !== 'object') {
    return createTextNodeWithHydration(String(node), ownerDocument)
  }

  // VNode
  const vnode = node as FictVNode

  // Function component
  if (typeof vnode.type === 'function') {
    return createComponent(vnode, namespace, ownerDocument, vnodeComponent, componentHostClaimed)
  }
  return createNonComponentElement(vnode, namespace, ownerDocument)
}

// Standalone roots and leaves with compiler-built literal props can bypass
// general materialization. Keys and spreads use createElement.
type TemplateVNode = FictVNode & { type: (props: Record<string, unknown>) => Node; key?: undefined }

/** @internal Only for a compiler-verified component invocation. Hydration,
 * SSR markers, hook context and error handling stay on the component path. */
export function __fictCreateTemplate(node: TemplateVNode): DOMElement {
  return createComponent(node, currentRoot?.renderNamespace ?? null, resolveOwnerDocument())
}

// Hydration claims re-enter the same component. Only creating its result
// consumes a level. A fresh compiler props literal needs no descriptor copy.
function templateLevel(depth: number): typeof vnodeComponent | undefined {
  if (!depth) return
  return {
    unwrap: raw => raw,
    props: (_, raw) => proxyProps(raw),
    create(node, namespace, doc, claimed = false) {
      const renderer = claimed ? this : templateLevel(depth - 1)
      return createComponent(node as FictVNode, namespace, doc, renderer, claimed)
    },
  }
}

// Only general VNodes have keys, constrained prop descriptors and arbitrary
// child values. Supply those operations together at the general call site.
const vnodeComponent = {
  create: createElementWithContext,
  unwrap: unwrapProps,
  props(vnode: FictVNode, raw: Record<string, unknown>) {
    return createPropsProxy(
      vnode.key === undefined ? raw : createKeyedComponentProps(raw, vnode.key),
    )
  },
}

function createComponent(
  vnode: FictVNode,
  namespace: NamespaceContext,
  ownerDocument: Document,
  renderer?: typeof vnodeComponent,
  componentHostClaimed = false,
): DOMElement {
  const component = vnode.type as (props: Record<string, unknown>) => FictNode
  const componentMeta = __fictGetComponentMeta(component)
  let hydrationRepairToken: object | null = null
  if (claims && claims.active() && !componentHostClaimed) {
    const result = claims.claimComponent(componentMeta?.id, ownerDocument, () =>
      renderer
        ? renderer.create(vnode, namespace, ownerDocument, true)
        : createComponent(vnode, namespace, ownerDocument, undefined, true),
    )
    if ('claimed' in result) return result.claimed
    hydrationRepairToken = result.repairToken
  }
  // Only an outstanding repair can suppress claims or replace the result.
  const restoreHydrationClaims =
    claims && hydrationRepairToken ? claims.suppressClaims(hydrationRepairToken) : undefined

  const rawProps = renderer ? renderer.unwrap(vnode.props ?? {}) : (vnode.props ?? {})
  const props = renderer ? renderer.props(vnode, rawProps) : proxyProps(rawProps)
  const componentType = (componentMeta?.id ?? component.name) || 'Anonymous'
  const hook = componentTools?.getDevtoolsHook()
  const componentName = component.name || 'Anonymous'
  const inspection = hook && componentTools?.register(hook, componentName)
  const ctx = __fictPushContext()
  const asyncErrorScope = ctx as { asyncFailure?: { error: unknown } | undefined }
  let setupCompleted = false
  if (inspection) {
    ctx.componentId = inspection.id
    if (inspection.parentId !== undefined) ctx.parentId = inspection.parentId
  }
  try {
    const renderRoot = currentRoot
    const previousRenderNamespace = renderRoot?.renderNamespace
    if (renderRoot) renderRoot.renderNamespace = namespace
    let rendered: FictNode
    try {
      rendered = withAsyncErrorScope(asyncErrorScope, () =>
        runComponentRender(() => component(props)),
      )
      setupCompleted = true
    } finally {
      if (renderRoot) renderRoot.renderNamespace = previousRenderNamespace
    }
    inspection?.rendered()
    // Check the mode before rendering any children. Nested renders can
    // enter a different SSR session.
    const makeHost = scopeHost?.isResumable() && !claims?.hydrating() ? scopeHost.create : undefined
    const content = renderer
      ? renderer.create(rendered, namespace, ownerDocument)
      : (rendered as DOMElement)
    const componentRoot = makeHost
      ? makeHost(content, namespace, ownerDocument, ctx, componentType, rawProps, componentMeta)
      : content
    inspection?.annotate(componentRoot)
    if (makeHost) return componentRoot
    if (scopeHost) {
      const wrapped = scopeHost.wrapComponent(ownerDocument, componentRoot)
      if (wrapped !== componentRoot) return wrapped
    }
    if (!claims || !hydrationRepairToken) return componentRoot
    restoreHydrationClaims?.()
    return claims.repair(hydrationRepairToken, componentRoot)
  } catch (err) {
    restoreHydrationClaims?.()
    if (claims && hydrationRepairToken) claims.abandonRepair(hydrationRepairToken)
    if (isAsyncRejection(err, asyncErrorScope)) {
      registerAsyncRejection(err)
      throw err
    }
    if (!setupCompleted && isAsyncPending(err)) {
      const failure = new Error(ASYNC_CONSUMER_ERROR)
      Object.defineProperty(failure, 'cause', { value: err, configurable: true })
      throw failure
    }
    if (handleSuspend(err as any)) {
      return ownerDocument.createComment('fict:suspend')
    }
    throw err
  } finally {
    restoreHydrationClaims?.()
    __fictPopContext()
  }
}

// Keep the generic fragment and intrinsic fallback out of the common path
// for compiled components that return DOM nodes directly.
function createNonComponentElement(
  vnode: FictVNode,
  namespace: NamespaceContext,
  ownerDocument: Document,
): DOMElement {
  if (vnode.type === Fragment) {
    const source = vnodePropSource(vnode.props)
    const children = (
      source ? reactive(() => source().children) : vnode.props?.children
    ) as FictNode
    return createChildFragment(children, namespace, ownerDocument)
  }

  const tagName = typeof vnode.type === 'string' ? vnode.type : 'div'
  const semanticTagName = tagName.toLowerCase()
  const resolvedNamespace = resolveNamespace(semanticTagName, namespace)
  const namespaceURI =
    resolvedNamespace === 'svg' ? SVG_NS : resolvedNamespace === 'mathml' ? MATHML_NS : null
  const domTagName =
    resolvedNamespace === 'svg'
      ? svgTagName(semanticTagName)
      : resolvedNamespace === 'mathml'
        ? semanticTagName
        : tagName
  assertValidDOMElementName(domTagName, namespaceURI !== null, namespaceURI ?? undefined)
  const isValue = vnode.props?.is
  const customIs = isReactive(isValue) ? untrack(isValue) : isValue
  const expected =
    namespaceURI !== null
      ? ownerDocument.createElementNS(namespaceURI, domTagName)
      : typeof customIs === 'string'
        ? ownerDocument.createElement(domTagName, { is: customIs })
        : ownerDocument.createElement(domTagName)
  const el = claims?.active() ? (claims.claimNodes(expected, () => expected) as Element) : expected
  const childParent =
    namespaceURI === null && el.localName === 'template' && 'content' in el
      ? (el as HTMLTemplateElement).content
      : (el as unknown as ParentNode & Node)
  const applyElement = () => {
    const source = vnodePropSource(vnode.props)
    if (source) {
      bindVNodeProps(
        el,
        () => resolveVNodeDOMProps(source()),
        resolvedNamespace === 'mathml' ? 'mathml' : resolvedNamespace === 'svg',
      )
    } else applyProps(el, vnode.props ?? {}, resolvedNamespace)
    const props = source ? source() : vnode.props
    const textOnly = namespaceURI === null && textOnlyTags.has(semanticTagName)
    if (source && !(namespaceURI === null && isHTMLVoidElement(semanticTagName))) {
      const owned = computed(() => propertyOwnsContents(el, source()))
      createRenderBinding(owned, propertyOwned => {
        if (propertyOwned || textOnly) claims?.claimPropertyContents(childParent)
        if (propertyOwned) return
        const children = () => source().children as FictNode
        if (textOnly) {
          bindTextContent(el, () => readTextChildren(children(), semanticTagName))
          return
        }
        const childNamespace = resolveChildNamespace(resolvedNamespace, el)
        createChildBinding(childParent, children, node =>
          createElementWithContext(node, childNamespace, ownerDocument),
        )
      })
      syncSelectValue(el)
      return
    }
    if (props && propertyOwnsContents(el, props)) {
      claims?.claimPropertyContents(childParent)
      return
    }
    const children = props?.children as FictNode
    if (textOnly && hasReactiveText(children)) {
      bindTextContent(el, () => readTextChildren(children, semanticTagName))
      claims?.claimPropertyContents(childParent)
      return
    }
    appendChildren(
      childParent,
      children,
      resolveChildNamespace(resolvedNamespace, el),
      ownerDocument,
    )
    syncSelectValue(el)
  }
  if (claims?.active()) claims.withHydration(childParent, applyElement)
  else applyElement()
  return el as DOMElement
}

// ============================================================================
// Child Node Handling
// ============================================================================

/**
 * Check if a value is a runtime binding handle
 */
function isBindingHandle(node: unknown): node is BindingHandle {
  return (
    node !== null &&
    typeof node === 'object' &&
    'marker' in node &&
    'dispose' in node &&
    typeof (node as BindingHandle).dispose === 'function'
  )
}

/**
 * Append a child node to a parent, handling all node types including reactive values.
 */
function appendChildNode(
  parent: ParentNode & Node,
  child: FictNode,
  namespace: NamespaceContext,
  ownerDocument: Document,
): void {
  if (child == null || typeof child === 'boolean') return
  const doc = parent.ownerDocument ?? ownerDocument

  if (isBindingHandle(child)) {
    registerRootCleanup(child.dispose)
    appendChildNode(parent, child.marker, namespace, doc)
    child.flush?.()
    return
  }

  if (typeof child === 'function') {
    if (isReactive(child)) {
      createChildBinding(parent, child as () => FictNode, node =>
        createElementWithContext(node, namespace, doc),
      )
    }
    return
  }

  if (Array.isArray(child)) return appendChildren(parent, child, namespace, doc)

  const domNode: Node =
    typeof child === 'object'
      ? (createElementWithContext(child as FictNode, namespace, doc) as Node)
      : createTextNodeWithHydration(String(child), doc)

  if (domNode.nodeType === 11) {
    for (const node of toNodeArray(domNode, ownerDocument)) {
      appendChildNode(parent, node as FictNode, namespace, doc)
    }
    return
  }

  if (domNode.ownerDocument !== parent.ownerDocument && parent.ownerDocument) {
    parent.ownerDocument.adoptNode(domNode)
  }

  if (
    claims?.active() &&
    (domNode.parentNode === parent || (parent.nodeType === 11 && domNode.parentNode))
  ) {
    return
  }

  takeNode(domNode)
  try {
    parent.appendChild(domNode)
  } catch (e) {
    if (parent.ownerDocument) {
      parent.appendChild(parent.ownerDocument.importNode(domNode, true))
      return
    }
    throw e
  }
}

/**
 * Append multiple children, handling arrays and nested structures.
 */
const textOnlyTags = new Set([
  'iframe',
  'noembed',
  'noframes',
  'noscript',
  'script',
  'style',
  'textarea',
  'title',
  'xmp',
])

function hasReactiveText(value: unknown): boolean {
  return isReactive(value) || (Array.isArray(value) && value.some(hasReactiveText))
}

function readTextChildren(value: unknown, tag: string): string {
  if (isReactive(value)) return readTextChildren(value(), tag)
  if (Array.isArray(value)) return value.map(child => readTextChildren(child, tag)).join('')
  if (value == null || typeof value === 'boolean' || typeof value === 'function') return ''
  if (typeof value === 'object') {
    if (isNodeLike(value) && value.nodeType === 3) return value.nodeValue ?? ''
    throw new TypeError(`<${tag}> only supports text children`)
  }
  return String(value)
}

function appendChildren(
  parent: ParentNode & Node,
  children: FictNode | FictNode[] | undefined,
  namespace: NamespaceContext,
  ownerDocument: Document,
): void {
  if (children === undefined) return

  if (Array.isArray(children)) {
    if (claims?.active()) {
      claims.appendChildren(children, Fragment, child =>
        appendChildNode(parent, child, namespace, ownerDocument),
      )
      return
    }
    for (const child of children) appendChildren(parent, child, namespace, ownerDocument)
    return
  }

  appendChildNode(parent, children, namespace, ownerDocument)
}

// ============================================================================
// Ref Handling
// ============================================================================

/**
 * Apply a ref to an element, supporting both callback and object refs.
 * Both types are automatically cleaned up on unmount.
 */
function applyRef(el: Element, value: unknown): void {
  if (isDev && !currentRoot) console.warn('rootless ref')
  bindRef(el, value)
}

// ============================================================================
// Props Handling
// ============================================================================

function propertyOwnsContents(el: Element, props: Record<string, unknown>): boolean {
  if ('children' in props) return false
  const has = (key: string) => key in props || 'prop:' + key in props
  return (
    has('textContent') ||
    has('innerHTML') ||
    has('innerText') ||
    'dangerouslySetInnerHTML' in props ||
    (el.localName === 'textarea' && (has('value') || has('defaultValue')))
  )
}

function resolveVNodeDOMProps(props: Record<string, unknown>): Record<string, unknown> {
  const snapshot = Object.create(null) as Record<string, unknown>
  for (const key of Object.keys(props)) {
    if (key === 'children') continue
    const raw = props[key]
    if (isStandardEventKey(key) || key.startsWith('on:') || key.startsWith('oncapture:')) {
      snapshot[key] = raw
      continue
    }
    // Leave boolean coercion to the writer shared with spread().
    snapshot[key] = isReactive(raw) ? raw() : raw
  }
  return snapshot
}

/**
 * Apply props to an HTML element, setting up reactive bindings as needed.
 * Shares the canonical prop dispatch with `assignProp` to avoid duplicating DOM rules.
 */
function applyProps(
  el: Element,
  props: Record<string, unknown>,
  namespace: ElementNamespaceContext,
): void {
  props = unwrapProps(props)
  const ns: boolean | 'mathml' =
    namespace === 'svg' ? true : namespace === 'mathml' ? 'mathml' : false
  const customized = 'is' in props

  for (const [key, value] of Object.entries(props)) {
    if (key === 'children') continue

    if (key === 'ref') {
      applyRef(el, value)
      continue
    }

    const capture = key.startsWith('oncapture:')
    if (capture || key.startsWith('on:') || isStandardEventKey(key)) {
      const { name, options } =
        capture || key.startsWith('on:')
          ? { name: key.slice(capture ? 10 : 3), options: capture }
          : parseDOMEvent(key)
      setElementEvent(
        el,
        name,
        value as MaybeReactive<EventListenerOrEventListenerObject | null | undefined>,
        options,
      )
      continue
    }

    // dangerouslySetInnerHTML: the object and its `__html` can both be reactive.
    if (key === 'dangerouslySetInnerHTML') {
      type RawHTML = { __html?: unknown } | null | undefined
      const html = (value as RawHTML)?.__html
      if (isReactive(value) || isReactive(html)) {
        const read = (): RawHTML => {
          const source = (isReactive(value) ? value() : value) as RawHTML
          const nextHtml = source?.__html
          return source && { __html: isReactive(nextHtml) ? nextHtml() : nextHtml }
        }
        createRenderBinding(read, next => setProp(el, key, next))
      } else if (html !== undefined) {
        setProp(el, key, value)
      }
      continue
    }

    if (isReactive(value)) {
      bindDirectProp(el, key, value, ns, customized)
    } else {
      assignProp(el, key, value, undefined, ns, true, customized, true)
    }
  }
}

// ============================================================================
// Exports for Advanced Usage
// ============================================================================

export {
  createTextBinding,
  createChildBinding,
  createAttributeBinding,
  createStyleBinding,
  createClassBinding,
  isReactive,
}

export type { BindingHandle, MaybeReactive }
