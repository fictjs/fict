import { resolveOwnerDocument } from './dom'
import { isDev } from './environment'
import { claimNodes, isHydratingActive } from './hydration'
import { untrack } from './scheduler'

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
    const tag = isSVG ? 'svg' : isMathML ? 'math' : null
    t.innerHTML = tag ? `<${tag}>${html}</${tag}>` : html
    const content = tag ? t.content.firstChild! : t.content
    // A cached child otherwise keeps the parsing fragment, template and
    // namespace wrapper alive for the lifetime of its rendering document.
    if (!forceFragment) {
      const first = content.firstChild
      if (first && !first.nextSibling) return content.removeChild(first)
    }
    if (isDev && !forceFragment) {
      const namespace = isSVG ? ' SVG' : isMathML ? ' MathML' : ''
      console.warn(`[fict] Multi-root${namespace} template.`)
    }
    if (!tag) return content

    // Remove the namespace wrapper without materializing or spreading a
    // live NodeList. Preserve the order and document of all fragment roots.
    const fragment = ownerDocument.createDocumentFragment()
    while (content.firstChild) fragment.appendChild(content.firstChild)
    return fragment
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
