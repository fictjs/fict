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

import { isAsyncPending } from './async-state'
import {
  createTextBinding,
  createAttributeBinding,
  createStyleBinding,
  createClassBinding,
  createClassListBinding,
  createChildBinding,
  reactive,
  bindVNodeProps,
  bindTextContent,
  bindEvent,
  bindRef,
  isReactive,
  parseDOMEvent,
  registerCreateElement,
  setElementProperty,
  setCustomElementProp,
  reflectedAttributeSetter,
  isStandardEventKey,
  shouldStringifyBooleanAttribute,
  attributeValue,
  writeDOMAttribute,
  setBooleanAttribute,
  setAttr,
  syncFormAttribute,
  type MaybeReactive,
  type AttributeSetter,
  type BindingHandle,
} from './binding'
import {
  Aliases,
  Properties,
  ChildProperties,
  getPropAlias,
  SVGElements,
  normalizeSVGAttributeName,
  resolveNamespacedAttribute,
} from './constants'
import { getSafeDevtoolsHook as getDevtoolsHook } from './devtools'
import { isDocumentFragmentLike, isHTMLElementLike, isNodeLike } from './dom-guards'
import { assertValidDOMAttributeName, assertValidDOMElementName } from './dom-names'
import { createRenderBinding } from './effect'
import { isHTMLVoidElement } from './html-void-elements'
import { __fictPushContext, __fictPopContext, __fictGetCurrentComponentId } from './hooks'
import {
  claimNodes,
  claimPropertyContents,
  claimEagerComponentHost,
  claimEagerComponentRange,
  hydratedRangeFragment,
  hydrateFragment,
  claimResumableScopeHost,
  claimText,
  abandonPendingHydrationRepair,
  finalizePendingHydrationRepair,
  getPendingHydrationRepairToken,
  isHydratingActive,
  suppressHydrationClaimsForPendingRepair,
  withHydration,
  withHydrationRange,
  type HydrationIssueHandler,
} from './hydration'
import { Fragment } from './jsx'
import {
  createRootContext,
  destroyRoot,
  flushDeferredMounts,
  flushOnMount,
  handleSuspend,
  pushRoot,
  popRoot,
  registerRootCleanup,
  getCurrentRoot,
  onMount,
  onCleanup,
  resolveParentOwnerDocument,
  resolveParentRenderNamespace,
  type RootContext,
  type RenderNamespaceContext,
} from './lifecycle'
import { toNodeArray } from './node-ops'
import { createPropsProxy, unwrapProps } from './props'
import { runComponentRender } from './render-phase'
import {
  __fictIsHydrating,
  __fictIsResumable,
  __fictIsSSR,
  __fictRegisterScope,
  __fictEnterHydration,
  __fictExitHydration,
  __fictGetComponentMeta,
  __fictRegisterResumedScopeTeardown,
} from './resume'
import { untrack } from './scheduler'
import { syncSelectValue } from './select-value'
import { computed, isAsyncRejection, registerAsyncRejection, withAsyncErrorScope } from './signal'
import type { DOMElement, FictNode, FictVNode } from './types'
import { vnodePropSource } from './vnode-reconcile'

type NamespaceContext = RenderNamespaceContext
type ElementNamespaceContext = 'html' | 'svg' | 'mathml'

export interface HydrateComponentOptions {
  onHydrationIssue?: HydrationIssueHandler | undefined
  strictHydration?: boolean | undefined
}

const SVG_NS = 'http://www.w3.org/2000/svg'
const HTML_NS = 'http://www.w3.org/1999/xhtml'
const MATHML_NS = 'http://www.w3.org/1998/Math/MathML'
const SVG_HTML_INTEGRATION_POINTS = new Set(['foreignobject', 'title', 'desc'])
const MATHML_TEXT_INTEGRATION_POINTS = new Set(['mi', 'mo', 'mn', 'ms', 'mtext'])
const MATHML_TEXT_INTEGRATION_EXCEPTIONS = new Set(['mglyph', 'malignmark'])
const FOREIGN_CONTENT_HTML_BREAKOUT_TAGS = new Set([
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
const SVG_TAG_NAME_ADJUSTMENTS: Readonly<Record<string, string>> = {
  altglyph: 'altGlyph',
  altglyphdef: 'altGlyphDef',
  altglyphitem: 'altGlyphItem',
  animatecolor: 'animateColor',
  animatemotion: 'animateMotion',
  animatetransform: 'animateTransform',
  clippath: 'clipPath',
  feblend: 'feBlend',
  fecolormatrix: 'feColorMatrix',
  fecomponenttransfer: 'feComponentTransfer',
  fecomposite: 'feComposite',
  feconvolvematrix: 'feConvolveMatrix',
  fediffuselighting: 'feDiffuseLighting',
  fedisplacementmap: 'feDisplacementMap',
  fedistantlight: 'feDistantLight',
  fedropshadow: 'feDropShadow',
  feflood: 'feFlood',
  fefunca: 'feFuncA',
  fefuncb: 'feFuncB',
  fefuncg: 'feFuncG',
  fefuncr: 'feFuncR',
  fegaussianblur: 'feGaussianBlur',
  feimage: 'feImage',
  femerge: 'feMerge',
  femergenode: 'feMergeNode',
  femorphology: 'feMorphology',
  feoffset: 'feOffset',
  fepointlight: 'fePointLight',
  fespecularlighting: 'feSpecularLighting',
  fespotlight: 'feSpotLight',
  fetile: 'feTile',
  feturbulence: 'feTurbulence',
  foreignobject: 'foreignObject',
  glyphref: 'glyphRef',
  lineargradient: 'linearGradient',
  radialgradient: 'radialGradient',
  textpath: 'textPath',
}
const isDev =
  typeof __DEV__ !== 'undefined'
    ? __DEV__
    : typeof process !== 'undefined' && process.env?.NODE_ENV !== 'production'

let nextComponentId = 1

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
  const props = Object.create(Object.getPrototypeOf(rawProps)) as Record<string, unknown>
  for (const prop of Reflect.ownKeys(rawProps)) {
    if (prop === 'key') continue
    const descriptor = Object.getOwnPropertyDescriptor(rawProps, prop)
    if (descriptor) {
      Object.defineProperty(props, prop, descriptor)
    }
  }
  Object.defineProperty(props, 'key', {
    value: key,
    enumerable: true,
    configurable: true,
    writable: true,
  })
  return props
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

const renderOwners = new WeakMap<HTMLElement, RootContext>()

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
  const root = createRootContext()
  let committed = false
  const mountBoundary = {
    deferred: new Set<RootContext>(),
    shouldDefer: () => !committed,
  }
  root.mountBoundary = mountBoundary
  root.ownerDocument = container.ownerDocument ?? document
  const prev = pushRoot(root)
  let dom: DOMElement = undefined as unknown as DOMElement
  let completed = false
  let disposed = false
  const teardown = () => {
    if (disposed) return
    disposed = true
    try {
      destroyRoot(root)
    } finally {
      // Cleanup may render a replacement into this container synchronously.
      // Only the root which still owns it may clear its contents.
      if (renderOwners.get(container) === root) {
        renderOwners.delete(container)
        container.innerHTML = ''
      }
    }
  }
  try {
    try {
      untrack(() => {
        const output = view()
        // Keep component lifecycle ownership inside this independent root.
        if (__fictIsHydrating()) {
          withHydration(container, () => {
            dom = createElement(output)
          })
        } else {
          dom = createElement(output)
        }
      })
    } finally {
      popRoot(prev)
    }

    renderOwners.set(container, root)
    if (!__fictIsHydrating()) {
      container.replaceChildren(dom)
    }
    container.setAttribute('data-fict-fine-grained', '1')

    committed = true
    flushDeferredMounts(mountBoundary)
    flushOnMount(root)

    completed = true
    return teardown
  } finally {
    if (!completed) {
      teardown()
    }
  }
}

/**
 * Hydrate compiled DOM output into an existing DOM container.
 * Compiled templates claim their DOM while the view runs. Marked reactive root
 * getters are materialized in the same hydration context; other return values
 * are ignored for compatibility with existing compiled entries.
 *
 * @param view - A compiled hydration entry that claims/creates DOM as it runs
 * @param container - The DOM container with existing SSR content
 * @returns A teardown function to unmount the view
 */
export function hydrateComponent(
  view: () => FictNode | void,
  container: HTMLElement,
  options: HydrateComponentOptions = {},
): () => void {
  return hydrateRoot(view, container, options, false)
}

/**
 * Attach a client view to completed server output. For shell streams, wait for
 * the response and its patches before hydrating. Pass the same initial data on
 * both sides, or let an explicitly pending client computation show its fallback.
 * The returned function disposes the client graph and unmounts its container.
 */
export function hydrate(
  view: () => FictNode,
  container: HTMLElement,
  options: HydrateComponentOptions = {},
): () => void {
  return hydrateRoot(() => createElement(view()), container, options, true)
}

function hydrateRoot(
  view: () => FictNode | void,
  container: HTMLElement,
  options: HydrateComponentOptions,
  clearOnDispose: boolean,
): () => void {
  const root = createRootContext()
  root.ownerDocument = container.ownerDocument ?? document
  const prev = pushRoot(root)
  let completed = false
  let hydrationEntered = false
  let teardown = () => {
    try {
      destroyRoot(root)
    } finally {
      if (clearOnDispose && renderOwners.get(container) === root) {
        renderOwners.delete(container)
        container.replaceChildren()
      }
    }
  }

  try {
    try {
      // Enable hydration flags for bindings that check __fictIsHydrating()
      __fictEnterHydration()
      hydrationEntered = true
      // Run the view function INSIDE withHydration so template() can claim nodes
      withHydration(
        container,
        () => {
          untrack(() => {
            const rendered = runComponentRender(view)
            if (typeof rendered === 'function' && isReactive(rendered)) createElement(rendered)
          })
        },
        {
          onHydrationIssue: options.onHydrationIssue,
          strictHydration: options.strictHydration,
        },
        false,
      )
    } finally {
      if (hydrationEntered) {
        __fictExitHydration()
      }
      popRoot(prev)
    }

    container.setAttribute('data-fict-fine-grained', '1')
    if (clearOnDispose) renderOwners.set(container, root)
    teardown = __fictRegisterResumedScopeTeardown(container, teardown)
    flushOnMount(root)

    completed = true
    return teardown
  } finally {
    if (!completed) {
      teardown()
    }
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
    getCurrentRoot()?.renderNamespace ?? null,
    resolveOwnerDocument(),
  )
}

export function createElementInNamespace(node: FictNode, namespace: NamespaceContext): DOMElement {
  return createElementWithContext(node, namespace, resolveOwnerDocument())
}

export function createElementInParentNamespace(node: FictNode, parent: Node): DOMElement {
  const ownerDocument = resolveParentOwnerDocument(parent, resolveOwnerDocument())
  const namespace = resolveParentRenderNamespace(parent, getCurrentRoot()?.renderNamespace ?? null)
  return createElementWithContext(node, namespace, ownerDocument)
}

/** @internal Compiler/runtime namespace guard for polymorphic component roots. */
function elementNamespaceMatches(
  tagName: string,
  expectedNamespace: ElementNamespaceContext,
  beforeInsertion?: boolean,
): boolean {
  // Early JSX values must claim their server DOM in the consumer's insertion scope.
  const owner = getCurrentRoot()
  if ((beforeInsertion ?? owner === preparingOwner) && (__fictIsSSR() || isHydratingActive()))
    return false
  const namespace = owner?.renderNamespace ?? null
  // A root with no inherited DOM context keeps the compiler's standalone
  // intrinsic semantics. Explicit HTML/foreign contexts must be compared.
  return namespace === null || resolveNamespace(tagName, namespace) === expectedNamespace
}

let preparingOwner: ReturnType<typeof getCurrentRoot> | null = null

// A render helper can live in another compiled module. Its caller knows when
// the result is being prepared for a later JSX insertion. Keep that information
// scoped to this synchronous evaluation and its current render owner.
function prepareChild<T>(read: () => T): T {
  const previousOwner = preparingOwner
  preparingOwner = getCurrentRoot()
  try {
    return read()
  } finally {
    preparingOwner = previousOwner
  }
}

export const __fictElementNamespaceMatches = /* @__PURE__ */ Object.assign(
  elementNamespaceMatches,
  {
    prepareChild,
  },
)

registerCreateElement(createElement)

function resolveNamespace(tagName: string, namespace: NamespaceContext): ElementNamespaceContext {
  const semanticTagName = tagName.toLowerCase()
  if (namespace === null || namespace === 'html') {
    if (semanticTagName === 'svg') return 'svg'
    if (semanticTagName === 'math') return 'mathml'
  }
  if (namespace === 'mathmlTextIntegration') {
    if (semanticTagName === 'svg') return 'svg'
    if (semanticTagName === 'math') return 'mathml'
    return MATHML_TEXT_INTEGRATION_EXCEPTIONS.has(semanticTagName) ? 'mathml' : 'html'
  }
  if (namespace === 'mathmlAnnotationXml') {
    return semanticTagName === 'svg' ? 'svg' : 'mathml'
  }
  if (namespace === 'html') return 'html'
  if (namespace === 'mathml') return 'mathml'
  if (namespace === 'svg') return 'svg'
  const adjustedSvgTagName = SVG_TAG_NAME_ADJUSTMENTS[semanticTagName] ?? semanticTagName
  if (isDev && SVGElements.has(adjustedSvgTagName)) return 'svg'
  return 'html'
}

function resolveChildNamespace(
  namespace: ElementNamespaceContext,
  element: Element,
): NamespaceContext {
  const semanticTagName = element.localName.toLowerCase()
  if (namespace === 'svg' && SVG_HTML_INTEGRATION_POINTS.has(semanticTagName)) {
    return 'html'
  }
  if (namespace === 'mathml') {
    if (MATHML_TEXT_INTEGRATION_POINTS.has(semanticTagName)) {
      return 'mathmlTextIntegration'
    }
    if (semanticTagName === 'annotation-xml') {
      const encoding = element.getAttribute('encoding')?.toLowerCase()
      if (encoding === 'text/html' || encoding === 'application/xhtml+xml') {
        return 'html'
      }
      return 'mathmlAnnotationXml'
    }
  }
  return namespace
}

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

function resolveOwnerDocument(ownerDocument?: Document): Document {
  return ownerDocument ?? getCurrentRoot()?.ownerDocument ?? document
}

function createTextNodeWithHydration(value: string, ownerDocument: Document): Text {
  if (!isHydratingActive()) {
    return ownerDocument.createTextNode(value)
  }
  return claimText(value, () => ownerDocument.createTextNode(value))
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

  // Null/undefined/false - empty placeholder
  if (node === null || node === undefined || node === false) {
    return createTextNodeWithHydration('', ownerDocument)
  }

  // A reactive root has the same owned lifetime and hydration range as a
  // reactive child. Reading it eagerly here would freeze component root values.
  if (isReactive(node)) {
    const fragment = ownerDocument.createDocumentFragment()
    const append = () => appendChildNode(fragment, node, namespace, ownerDocument)
    if (isHydratingActive()) return hydrateFragment(ownerDocument, append)
    append()
    return fragment
  }

  // Non-reactive function values are not valid DOM nodes.
  // Keep callback values inert instead of stringifying function source.
  if (typeof node === 'function') {
    return createTextNodeWithHydration('', ownerDocument)
  }

  if (typeof node === 'object' && node !== null && !isNodeLike(node, ownerDocument)) {
    // Handle BindingHandle (list/conditional bindings, etc)
    if ('marker' in node) {
      const handle = node as { marker: unknown; dispose?: () => void; flush?: () => void }
      // Register dispose cleanup if available
      if (typeof handle.dispose === 'function') {
        registerRootCleanup(handle.dispose)
      }
      if (typeof handle.flush === 'function') {
        const runFlush = () => handle.flush && handle.flush()
        if (typeof queueMicrotask === 'function') {
          queueMicrotask(runFlush)
        } else {
          Promise.resolve()
            .then(runFlush)
            .catch(() => undefined)
        }
      }
      return createElementWithContext(handle.marker as FictNode, namespace, ownerDocument)
    }
  }

  // Array - create fragment
  if (Array.isArray(node)) {
    const frag = ownerDocument.createDocumentFragment()
    const append = () => appendChildren(frag, node, namespace, ownerDocument)
    if (isHydratingActive()) return hydrateFragment(ownerDocument, append)
    append()
    return frag
  }

  // Primitive values - text node
  if (typeof node === 'string' || typeof node === 'number' || typeof node === 'bigint') {
    return createTextNodeWithHydration(String(node), ownerDocument)
  }

  if (typeof node === 'boolean') {
    return createTextNodeWithHydration('', ownerDocument)
  }

  // VNode
  const vnode = node as FictVNode

  // Function component
  if (typeof vnode.type === 'function') {
    const component = vnode.type
    const componentMeta = __fictGetComponentMeta(component)
    let hydrationRepairToken: object | null = null
    if (isHydratingActive() && !componentHostClaimed) {
      const eagerRange = claimEagerComponentRange()
      if (eagerRange) {
        withHydrationRange(eagerRange.start.nextSibling, eagerRange.end, ownerDocument, () =>
          createElementWithContext(node, namespace, ownerDocument, true),
        )
        return hydratedRangeFragment(eagerRange.start, eagerRange.end) as DOMElement
      }
      if (componentMeta?.id) {
        const scopeHost = claimResumableScopeHost(componentMeta.id)
        if (scopeHost) return scopeHost as DOMElement
      }
      const eagerHost = claimEagerComponentHost()
      if (eagerHost) {
        withHydration(eagerHost, () =>
          createElementWithContext(node, namespace, ownerDocument, true),
        )
        return eagerHost as DOMElement
      }
      hydrationRepairToken = getPendingHydrationRepairToken()
    }
    const restoreHydrationClaims = suppressHydrationClaimsForPendingRepair(hydrationRepairToken)

    const rawProps = unwrapProps(vnode.props ?? {}) as Record<string, unknown>
    const baseProps =
      vnode.key === undefined ? rawProps : createKeyedComponentProps(rawProps, vnode.key)

    const props = createPropsProxy(baseProps)
    const componentType = (componentMeta?.id ?? component.name) || 'Anonymous'
    // Create a fresh hook context for this component instance.
    // This preserves slot state across re-renders driven by __fictRender.
    const hook = isDev ? getDevtoolsHook() : undefined
    const componentName = component.name || 'Anonymous'
    const parentId = hook ? __fictGetCurrentComponentId() : undefined
    const componentId = hook ? nextComponentId++ : undefined

    // Register component
    if (hook?.registerComponent && componentId !== undefined) {
      hook.registerComponent(componentId, componentName, parentId)
    }

    const ctx = __fictPushContext()
    const asyncErrorScope = ctx as { asyncFailure?: { error: unknown } | undefined }
    let setupCompleted = false
    if (componentId !== undefined) {
      ctx.componentId = componentId
      if (parentId !== undefined) {
        ctx.parentId = parentId
      }
    }

    try {
      const renderRoot = getCurrentRoot()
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
      let mountElements: HTMLElement[] | undefined

      if (hook && componentId !== undefined) {
        hook.componentRender?.(componentId)
      }

      // Register lifecycle hooks
      if (hook && componentId !== undefined) {
        onMount(() => {
          hook.componentMount?.(componentId, mountElements)
        })
        onCleanup(() => hook.componentUnmount?.(componentId))
      }
      if (__fictIsResumable() && !__fictIsHydrating()) {
        // Components are logically transparent: create their roots in the
        // original call-site namespace, not as children of the physical host.
        const content = createElementWithContext(rendered as FictNode, namespace, ownerDocument)
        const hostNamespace = resolveNamespace('fict-host', namespace)
        const host =
          hostNamespace === 'svg'
            ? ownerDocument.createElementNS(SVG_NS, 'fict-host')
            : hostNamespace === 'mathml'
              ? ownerDocument.createElementNS(MATHML_NS, 'fict-host')
              : ownerDocument.createElement('fict-host')
        const physicalHostChildNamespace = resolveChildNamespace(hostNamespace, host)
        assertResumableHostPreservesRootNamespaces(
          content,
          physicalHostChildNamespace,
          componentType,
        )
        host.setAttribute('data-fict-host', '')
        if (hostNamespace === 'html' && (host as HTMLElement).style) {
          ;(host as HTMLElement).style.display = 'contents'
        }
        const meta = componentMeta
        const typeKey = componentType
        __fictRegisterScope(ctx, host, typeKey, rawProps)
        if (meta?.resume) {
          host.setAttribute('data-fict-h', meta.resume)
        }
        if (isDocumentFragmentLike(content, ownerDocument)) {
          host.append(...Array.from(content.childNodes))
        } else {
          host.appendChild(content)
        }
        if (hook && componentId !== undefined) {
          mountElements = collectComponentMountElements(host)
          annotateComponentElements(mountElements, componentId, componentName)
        }
        return host as DOMElement
      }
      const componentRoot = createElementWithContext(rendered as FictNode, namespace, ownerDocument)
      if (hook && componentId !== undefined) {
        mountElements = collectComponentMountElements(componentRoot)
        annotateComponentElements(mountElements, componentId, componentName)
      }
      if (__fictIsSSR()) {
        const range = ownerDocument.createDocumentFragment()
        range.append(
          ownerDocument.createComment('fict:component-start'),
          componentRoot,
          ownerDocument.createComment('fict:component-end'),
        )
        return range as DOMElement
      }
      restoreHydrationClaims()
      return finalizePendingHydrationRepair(hydrationRepairToken, componentRoot) as DOMElement
    } catch (err) {
      restoreHydrationClaims()
      abandonPendingHydrationRepair(hydrationRepairToken)
      if (isAsyncRejection(err, asyncErrorScope)) {
        registerAsyncRejection(err)
        throw err
      }
      if (!setupCompleted && isAsyncPending(err)) {
        const failure = new Error(
          '[fict] A pending async value needs a reactive render consumer. Read it in a binding or createAsyncEffect; synchronous component setup cannot resume after a thrown read.',
        )
        Object.defineProperty(failure, 'cause', { value: err, configurable: true })
        throw failure
      }
      if (handleSuspend(err as any)) {
        return ownerDocument.createComment('fict:suspend')
      }
      throw err
    } finally {
      restoreHydrationClaims()
      __fictPopContext()
    }
  }

  // Fragment
  if (vnode.type === Fragment) {
    const frag = ownerDocument.createDocumentFragment()
    const source = vnodePropSource(vnode.props)
    const children = (
      source ? reactive(() => source().children) : vnode.props?.children
    ) as FictNode
    if (isHydratingActive()) {
      return hydrateFragment(ownerDocument, () =>
        appendChildren(frag, children, namespace, ownerDocument),
      )
    }
    appendChildren(frag, children, namespace, ownerDocument)
    return frag
  }

  // HTML Element
  const tagName = typeof vnode.type === 'string' ? vnode.type : 'div'
  const resolvedNamespace = resolveNamespace(tagName, namespace)
  const namespaceURI =
    resolvedNamespace === 'svg' ? SVG_NS : resolvedNamespace === 'mathml' ? MATHML_NS : null
  const semanticTagName = tagName.toLowerCase()
  const domTagName =
    resolvedNamespace === 'svg'
      ? (SVG_TAG_NAME_ADJUSTMENTS[semanticTagName] ?? semanticTagName)
      : resolvedNamespace === 'mathml'
        ? semanticTagName
        : tagName
  assertValidDOMElementName(domTagName, namespaceURI !== null, namespaceURI ?? undefined)
  const isValue = vnode.props?.is
  const customIs = isReactive(isValue) ? untrack(isValue) : isValue
  const createDOMElement = () =>
    namespaceURI !== null
      ? ownerDocument.createElementNS(namespaceURI, domTagName)
      : typeof customIs === 'string'
        ? ownerDocument.createElement(domTagName, { is: customIs })
        : ownerDocument.createElement(domTagName)
  const expected = createDOMElement()
  const el = isHydratingActive() ? (claimNodes(expected, () => expected) as Element) : expected
  const childParent =
    namespaceURI === null && el.localName === 'template' && 'content' in el
      ? (el as HTMLTemplateElement).content
      : (el as unknown as ParentNode & Node)
  const applyElement = () => {
    const source = vnodePropSource(vnode.props)
    if (source) {
      bindVNodeProps(
        el,
        () => resolveVNodeDOMProps(el, source(), resolvedNamespace),
        resolvedNamespace === 'mathml' ? 'mathml' : resolvedNamespace === 'svg',
      )
    } else applyProps(el, vnode.props ?? {}, resolvedNamespace)
    // A live child range inserts markers. HTML parsing discards every child
    // of a void element, so materialize only explicitly supplied children there.
    const props = source ? source() : vnode.props
    if (props && propertyOwnsContents(el, props)) {
      claimPropertyContents(childParent)
      if (source) {
        // A reconciled VNode can transfer its children between a property and
        // explicit child VNodes without replacing the host element.
        const owned = computed(() => propertyOwnsContents(el, source()))
        createRenderBinding(owned, propertyOwned => {
          if (propertyOwned) return
          const childNamespace = resolveChildNamespace(resolvedNamespace, el)
          return createChildBinding(
            childParent,
            () => source().children as FictNode,
            node => createElementWithContext(node, childNamespace, ownerDocument),
          ).dispose
        })
      }
      return
    }
    const children = source
      ? namespaceURI === null && isHTMLVoidElement(semanticTagName)
        ? source().children
        : reactive(() => source().children)
      : vnode.props?.children
    if (namespaceURI === null && textOnlyTags.has(semanticTagName) && hasReactiveText(children)) {
      bindTextContent(el, () => readTextChildren(children, semanticTagName))
      claimPropertyContents(childParent)
      return
    }
    appendChildren(
      childParent,
      children as FictNode,
      resolveChildNamespace(resolvedNamespace, el),
      ownerDocument,
    )
    syncSelectValue(el)
  }
  if (isHydratingActive()) {
    withHydration(childParent, applyElement)
  } else {
    applyElement()
  }
  return el as DOMElement
}

/**
 * Create a template cloning factory from an HTML string.
 * Used by the compiler for efficient DOM generation.
 *
 * @param html - The HTML string to create a template from
 * @param isImportNode - Use importNode for elements like img/iframe
 * @param isSVG - Whether the template is SVG content
 * @param isMathML - Whether the template is MathML content
 * @param forceFragment - Preserve the virtual JSX fragment root even when it has one child
 */
export function template(
  html: string,
  isImportNode?: boolean,
  isSVG?: boolean,
  isMathML?: boolean,
  forceFragment?: boolean,
): () => Node {
  const nodeByDocument = new WeakMap<Document, Node>()
  // Template content belongs to an inert document. Import custom elements into
  // the rendering document so registered setters exist before prop bindings.
  const needsImport = isImportNode || /<[a-z][^\s/>]*-|\sis\s*=/i.test(html)

  const create = (ownerDocument: Document): Node => {
    const t = ownerDocument.createElement('template')

    if (isSVG) {
      // fix: Wrap HTML in <svg> to parse content in SVG namespace
      // Then extract the actual content (firstChild of the wrapper svg)
      t.innerHTML = `<svg>${html}</svg>`
      const wrapper = (t as HTMLTemplateElement).content.firstChild!
      // Dev check for multi-root SVG templates
      if (isDev && !forceFragment && wrapper.childNodes.length !== 1) {
        console.warn('[fict] Multi-root SVG template.')
      }
      if (!forceFragment && wrapper.childNodes.length === 1) {
        return wrapper.firstChild!
      }
      // Preserve all root nodes by returning a fragment
      const fragment = ownerDocument.createDocumentFragment()
      fragment.append(...Array.from(wrapper.childNodes))
      return fragment
    }
    if (isMathML) {
      // fix: Wrap HTML in <math> to parse content in MathML namespace
      // Then extract the actual content (firstChild of the wrapper math)
      t.innerHTML = `<math>${html}</math>`
      const wrapper = (t as HTMLTemplateElement).content.firstChild!
      // Dev check for multi-root MathML templates
      if (isDev && !forceFragment && wrapper.childNodes.length !== 1) {
        console.warn('[fict] Multi-root MathML template.')
      }
      if (!forceFragment && wrapper.childNodes.length === 1) {
        return wrapper.firstChild!
      }
      // Preserve all root nodes by returning a fragment
      const fragment = ownerDocument.createDocumentFragment()
      fragment.append(...Array.from(wrapper.childNodes))
      return fragment
    }

    t.innerHTML = html
    const content = (t as HTMLTemplateElement).content
    // Dev check for multi-root templates
    if (isDev && !forceFragment && content.childNodes.length !== 1) {
      console.warn('[fict] Multi-root template.')
    }
    if (!forceFragment && content.childNodes.length === 1) {
      return content.firstChild!
    }
    // Preserve all root nodes by returning a fragment
    return content
  }

  const getBase = (ownerDocument: Document): Node => {
    const cached = nodeByDocument.get(ownerDocument)
    if (cached) return cached
    const created = create(ownerDocument)
    nodeByDocument.set(ownerDocument, created)
    return created
  }

  // Create the cloning function
  const fn = needsImport
    ? () =>
        untrack(() => {
          const ownerDocument = resolveOwnerDocument()
          const base = getBase(ownerDocument)
          return isHydratingActive()
            ? claimNodes(base, () => ownerDocument.importNode(base, true))
            : ownerDocument.importNode(base, true)
        })
    : () => {
        const base = getBase(resolveOwnerDocument())
        return isHydratingActive()
          ? claimNodes(base, () => base.cloneNode(true))
          : base.cloneNode(true)
      }

  // Add cloneNode property for compatibility
  ;(fn as { cloneNode?: typeof fn }).cloneNode = fn

  return fn
}

// ============================================================================
// Child Node Handling
// ============================================================================

// Use the comprehensive Properties set from constants for property binding
// These properties must update via DOM property semantics rather than attributes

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
  const parentOwnerDocument = parent.ownerDocument ?? ownerDocument

  // Skip nullish values
  if (child === null || child === undefined || typeof child === 'boolean') {
    return
  }

  // Handle BindingHandle (recursive)
  if (isBindingHandle(child)) {
    registerRootCleanup(child.dispose)
    appendChildNode(parent, child.marker, namespace, parentOwnerDocument)
    // Flush pending nodes now that markers are in the DOM
    child.flush?.()
    return
  }

  // Handle function children:
  // - reactive accessors (signals/computed/getters) become child bindings
  // - non-reactive callbacks stay inert
  if (typeof child === 'function') {
    const childGetter = child as () => FictNode
    if (isReactive(childGetter)) {
      createChildBinding(parent, childGetter, node =>
        createElementWithContext(node, namespace, parentOwnerDocument),
      )
      return
    }
    return
  }

  // Static child - create element and append
  if (Array.isArray(child)) {
    appendChildren(parent, child, namespace, parentOwnerDocument)
    return
  }

  // Cast to Node for remaining logic
  let domNode: Node
  if (typeof child !== 'object' || child === null) {
    domNode = createTextNodeWithHydration(String(child ?? ''), parentOwnerDocument)
  } else {
    domNode = createElementWithContext(child as any, namespace, parentOwnerDocument) as Node
  }

  // Handle DocumentFragment manually to avoid JSDOM issues
  if (domNode.nodeType === 11) {
    const children = toNodeArray(domNode, ownerDocument)
    for (const node of children) {
      appendChildNode(parent, node as FictNode, namespace, parentOwnerDocument)
    }
    return
  }

  if (domNode.ownerDocument !== parent.ownerDocument && parent.ownerDocument) {
    parent.ownerDocument.adoptNode(domNode)
  }

  if (
    isHydratingActive() &&
    (domNode.parentNode === parent || (parent.nodeType === 11 && domNode.parentNode))
  ) {
    return
  }

  try {
    parent.appendChild(domNode)
  } catch (e: any) {
    if (parent.ownerDocument) {
      const clone = parent.ownerDocument.importNode(domNode, true)
      parent.appendChild(clone)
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
    if (!isHydratingActive()) {
      for (const child of children) appendChildren(parent, child, namespace, ownerDocument)
      return
    }
    // HTML parsing merges adjacent text. Build the same text runs on the client
    // so arrays returned from components can claim their server nodes exactly.
    let text: string | undefined
    const flushText = () => {
      if (text === undefined) return
      appendChildNode(parent, text, namespace, ownerDocument)
      text = undefined
    }
    const append = (child: FictNode): void => {
      if (Array.isArray(child)) {
        for (const nested of child) append(nested)
      } else if (
        typeof child === 'string' ||
        typeof child === 'number' ||
        typeof child === 'bigint'
      ) {
        text = (text ?? '') + String(child)
      } else if (child != null && typeof child !== 'boolean') {
        flushText()
        appendChildNode(parent, child, namespace, ownerDocument)
      }
    }
    for (const child of children) append(child)
    flushText()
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
  if (!getCurrentRoot() && isDev) {
    console.warn('rootless ref')
  }
  bindRef(el, value)
}

// ============================================================================
// Props Handling
// ============================================================================

function propertyOwnsContents(el: Element, props: Record<string, unknown>): boolean {
  return (
    !('children' in props) &&
    ('textContent' in props ||
      'innerHTML' in props ||
      'innerText' in props ||
      'dangerouslySetInnerHTML' in props ||
      (el.localName === 'textarea' && ('value' in props || 'defaultValue' in props)))
  )
}

function resolveVNodeDOMProps(
  el: Element,
  props: Record<string, unknown>,
  namespace: ElementNamespaceContext,
): Record<string, unknown> {
  const snapshot = Object.create(null) as Record<string, unknown>
  for (const key of Object.keys(props)) {
    if (key === 'children') continue
    const raw = props[key]
    if (isStandardEventKey(key) || key.startsWith('on:') || key.startsWith('oncapture:')) {
      snapshot[key] = raw
      continue
    }
    let value = isReactive(raw) ? raw() : raw
    if (typeof value === 'boolean') {
      const attribute = key.startsWith('attr:') ? key.slice(5) : key
      const property =
        key.startsWith('prop:') ||
        key.startsWith('bool:') ||
        key === 'ref' ||
        key === 'class' ||
        key === 'className' ||
        key === 'classList' ||
        (namespace === 'html' &&
          !key.startsWith('attr:') &&
          (el.tagName.includes('-') ||
            'is' in props ||
            (isDev ? Properties.has(key) || getPropAlias(key, el.tagName) : key in el)))
      if (
        !property &&
        !resolveNamespacedAttribute(key) &&
        !shouldStringifyBooleanAttribute(attribute)
      )
        value = value ? '' : null
    }
    snapshot[key] = value
  }
  return snapshot
}

/**
 * Apply props to an HTML element, setting up reactive bindings as needed.
 * Uses comprehensive property constants for correct attribute/property handling.
 */
function applyProps(
  el: Element,
  props: Record<string, unknown>,
  namespace: ElementNamespaceContext,
): void {
  props = unwrapProps(props)
  const tagName = el.tagName
  const isSVG = namespace === 'svg'
  const isHTML = namespace === 'html'

  // Check if this is a custom element
  const isCE = isHTML && (tagName.includes('-') || 'is' in props)

  for (const [rawKey, value] of Object.entries(props)) {
    let key = rawKey
    if (key === 'children') continue

    // Ref handling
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
      bindEvent(
        el,
        name,
        value as MaybeReactive<EventListenerOrEventListenerObject | null | undefined>,
        options,
      )
      continue
    }

    // Class/ClassName
    if (key === 'class' || key === 'className') {
      createClassBinding(el, value as MaybeReactive<string | Record<string, boolean> | null>)
      continue
    }

    // classList for object-style class binding
    if (key === 'classList') {
      createClassListBinding(el, value as MaybeReactive<Record<string, boolean> | null>)
      continue
    }

    // Style
    if (key === 'style') {
      createStyleBinding(
        el,
        value as MaybeReactive<string | Record<string, string | number> | null>,
      )
      continue
    }

    // dangerouslySetInnerHTML
    if (key === 'dangerouslySetInnerHTML' && value && typeof value === 'object') {
      const htmlValue = (value as { __html?: string }).__html
      if (htmlValue !== undefined) {
        if (isReactive(htmlValue)) {
          createAttributeBinding(el, 'innerHTML', htmlValue as () => unknown, setInnerHTML)
        } else {
          el.innerHTML = htmlValue
        }
      }
      continue
    }

    if (isSVG) {
      key = normalizeSVGAttributeName(key)
    }

    // Child properties (innerHTML, textContent, etc.)
    if (
      (isDev && ChildProperties.has(key)) ||
      key === 'innerHTML' ||
      key === 'textContent' ||
      key === 'innerText' ||
      key === 'children'
    ) {
      createAttributeBinding(el, key, value as MaybeReactive<unknown>, setProperty)
      continue
    }

    // Forced attribute via attr: prefix
    if (key.slice(0, 5) === 'attr:') {
      createAttributeBinding(el, key.slice(5), value as MaybeReactive<unknown>, setAttribute)
      continue
    }

    // Forced boolean attribute via bool: prefix
    if (key.slice(0, 5) === 'bool:') {
      createAttributeBinding(el, key.slice(5), value as MaybeReactive<unknown>, setBooleanAttribute)
      continue
    }

    // Forced property via prop: prefix
    if (key.slice(0, 5) === 'prop:') {
      createAttributeBinding(el, key.slice(5), value as MaybeReactive<unknown>, setProperty)
      continue
    }

    if (resolveNamespacedAttribute(key)) {
      createAttributeBinding(el, key, value as MaybeReactive<unknown>, setAttr)
      continue
    }

    const reflected = isHTML && reflectedAttributeSetter(el, key)
    if (reflected) {
      createAttributeBinding(el, key, value as MaybeReactive<unknown>, reflected)
      continue
    }

    // Check for property alias (element-specific mappings)
    const propAlias = isHTML && isDev ? getPropAlias(key, tagName) : undefined
    const isProperty = isHTML
      ? isDev
        ? Properties.has(key)
        : key in (el as unknown as Record<string, unknown>)
      : false

    // Handle properties and element-specific attributes
    if (propAlias || isProperty || isCE) {
      const propName = propAlias || key
      // Custom setters and rich values use properties; ordinary attributes
      // keep their authored names, including data-* and tabindex.
      if (isCE && !isProperty && !propAlias) {
        createAttributeBinding(el, propName, value as MaybeReactive<unknown>, setCustomElementProp)
      } else {
        createAttributeBinding(el, propName, value as MaybeReactive<unknown>, setProperty)
      }
      continue
    }

    // Regular attributes (potentially reactive)
    // Apply alias mapping (className -> class, htmlFor -> for)
    const attrName =
      (isHTML || key === 'htmlFor') && Object.prototype.hasOwnProperty.call(Aliases, key)
        ? Aliases[key]!
        : key
    createAttributeBinding(el, attrName, value as MaybeReactive<unknown>, setAttribute)
  }
}

// ============================================================================
// Attribute Setters
// ============================================================================

/**
 * Set an attribute on an element, handling various value types.
 */
const setAttribute: AttributeSetter = (el: Element, key: string, value: unknown): void => {
  const type = typeof value
  if (value != null && type !== 'boolean' && type !== 'string' && type !== 'number' && key in el) {
    assertValidDOMAttributeName(key)
    ;(el as unknown as Record<string, unknown>)[key] = value
  } else {
    writeDOMAttribute(el, key, attributeValue(key, value), false)
  }
  syncFormAttribute(el, key)
}

/**
 * Set a property on an element, ensuring nullish values clear sensibly.
 */
const setProperty: AttributeSetter = (el: Element, key: string, value: unknown): void => {
  if (value === undefined || value === null) {
    const fallback = key === 'checked' || key === 'selected' ? false : ''
    setElementProperty(el, key, fallback)
    return
  }

  // Handle style object binding style={{ color: 'red' }}
  if (key === 'style' && typeof value === 'object' && value !== null) {
    for (const k in value as Record<string, string>) {
      const v = (value as Record<string, string>)[k]
      if (v !== undefined) {
        ;((el as HTMLElement).style as unknown as Record<string, string>)[k] = String(v)
      }
    }
    return
  }

  setElementProperty(el, key, value)
}

/**
 * Set innerHTML on an element (used for dangerouslySetInnerHTML)
 */
const setInnerHTML: AttributeSetter = (el: Element, _key: string, value: unknown): void => {
  const next = value == null ? '' : String(value)
  const node = el as HTMLElement
  if (node.innerHTML === next) return
  node.innerHTML = next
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
