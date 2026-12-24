import { resolveOwnerDocument } from './dom'
import { isDev } from './environment'
import { claimNodes, isHydratingActive } from './hydration'
import { currentRoot } from './lifecycle'
import { trackFragment } from './node-ops'
import { scopeHost } from './resume-context'
import { untrack } from './scheduler'

// Share the parser across factories. Publish only completed bases so a
// failed parse can be retried in this document without disturbing others.
function templateBase(
  ownerDocument: Document,
  nodeByDocument: WeakMap<Document, Node>,
  html: string,
  tag: 'svg' | 'math' | null,
  forceFragment?: boolean,
): Node {
  const cached = nodeByDocument.get(ownerDocument)
  if (cached) return cached
  const t = ownerDocument.createElement('template')
  t.innerHTML = tag ? `<${tag}>${html}</${tag}>` : html
  const content = tag ? t.content.firstChild! : t.content
  // The DOM of the server splits text at entities, but template paths count it as one node.
  if (scopeHost) content.normalize()
  // A cached child otherwise keeps the parsing fragment, template and
  // namespace wrapper alive for the lifetime of its rendering document.
  const first = forceFragment ? null : content.firstChild
  let base: Node
  if (first && !first.nextSibling) {
    base = content.removeChild(first)
  } else {
    if (isDev && !forceFragment) {
      const namespace = tag === 'svg' ? ' SVG' : tag === 'math' ? ' MathML' : ''
      console.warn(`[fict] Multi-root${namespace} template.`)
    }
    if (!tag) base = content
    else {
      // Drop the namespace wrapper without retaining its live NodeList.
      const fragment = ownerDocument.createDocumentFragment()
      while (content.firstChild) fragment.appendChild(content.firstChild)
      base = fragment
    }
  }
  nodeByDocument.set(ownerDocument, base)
  return base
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
  // An unused template needs no cache. Keeping the weak keys local to
  // each factory also releases the table when the factory goes away.
  let nodeByDocument: WeakMap<Document, Node> | undefined
  // Template content belongs to an inert document. Import custom elements into
  // the rendering document so registered setters exist before prop bindings.
  const tag = isSVG ? 'svg' : isMathML ? 'math' : null
  const needsImport = isImportNode || /<[a-z][^\s/>]*-|\sis\s*=/i.test(html)

  const clone = () => {
    const owner = resolveOwnerDocument()
    const base = templateBase(owner, (nodeByDocument ??= new WeakMap()), html, tag, forceFragment)
    if (isHydratingActive())
      return claimNodes(base, () =>
        needsImport ? owner.importNode(base, true) : base.cloneNode(true),
      )
    const instance = needsImport ? owner.importNode(base, true) : base.cloneNode(true)
    if (instance.nodeType === 11) trackFragment(instance, currentRoot)
    return forceFragment && scopeHost ? scopeHost.fragment(instance) : instance
  }
  // Importing a custom element may run user code during its construction.
  const fn = needsImport ? () => untrack(clone) : clone

  // Add cloneNode property for compatibility
  ;(fn as { cloneNode?: typeof fn }).cloneNode = fn

  return fn
}
