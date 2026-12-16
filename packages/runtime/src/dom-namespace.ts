import { SVGElements } from './constants'

export type RenderNamespaceContext =
  | 'html'
  | 'svg'
  | 'mathml'
  | 'mathmlTextIntegration'
  | 'mathmlAnnotationXml'
  | null

export type ElementNamespaceContext = 'html' | 'svg' | 'mathml'

export const SVG_NS = 'http://www.w3.org/2000/svg'
export const HTML_NS = 'http://www.w3.org/1999/xhtml'
export const MATHML_NS = 'http://www.w3.org/1998/Math/MathML'
const SVG_HTML_INTEGRATION_POINTS = new Set(['foreignobject', 'title', 'desc'])
const MATHML_TEXT_INTEGRATION_POINTS = new Set(['mi', 'mo', 'mn', 'ms', 'mtext'])
const MATHML_TEXT_INTEGRATION_EXCEPTIONS = new Set(['mglyph', 'malignmark'])

const isDev =
  typeof __DEV__ !== 'undefined'
    ? __DEV__
    : typeof process !== 'undefined' && process.env?.NODE_ENV !== 'production'

// The HTML parser restores mixed-case SVG names. Build the same mapping
// only when a render needs it, keeping each canonical spelling once.
let svgTagNames: Record<string, string> | undefined
export function svgTagName(localName: string): string {
  if (!svgTagNames) {
    const names: Record<string, string> = Object.create(null)
    for (const tag of [
      'altGlyph',
      'altGlyphDef',
      'altGlyphItem',
      'animateColor',
      'animateMotion',
      'animateTransform',
      'clipPath',
      'feBlend',
      'feColorMatrix',
      'feComponentTransfer',
      'feComposite',
      'feConvolveMatrix',
      'feDiffuseLighting',
      'feDisplacementMap',
      'feDistantLight',
      'feDropShadow',
      'feFlood',
      'feFuncA',
      'feFuncB',
      'feFuncG',
      'feFuncR',
      'feGaussianBlur',
      'feImage',
      'feMerge',
      'feMergeNode',
      'feMorphology',
      'feOffset',
      'fePointLight',
      'feSpecularLighting',
      'feSpotLight',
      'feTile',
      'feTurbulence',
      'foreignObject',
      'glyphRef',
      'linearGradient',
      'radialGradient',
      'textPath',
    ]) {
      names[tag.toLowerCase()] = tag
    }
    svgTagNames = names
  }
  return svgTagNames[localName] ?? localName
}

/** Resolve a lowercased tag at a logical DOM insertion point. */
export function resolveNamespace(
  semanticTagName: string,
  namespace: RenderNamespaceContext,
): ElementNamespaceContext {
  if (namespace === 'svg' || namespace === 'mathml') return namespace
  if (semanticTagName === 'svg') return 'svg'
  if (namespace === 'mathmlAnnotationXml' || semanticTagName === 'math') return 'mathml'
  if (
    namespace === 'mathmlTextIntegration' &&
    MATHML_TEXT_INTEGRATION_EXCEPTIONS.has(semanticTagName)
  )
    return 'mathml'
  if (namespace === null && isDev && SVGElements.has(svgTagName(semanticTagName))) return 'svg'
  return 'html'
}

export function resolveChildNamespace(
  namespace: ElementNamespaceContext,
  element: Element,
): RenderNamespaceContext {
  if (namespace === 'html') return 'html'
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

/** Resolve the namespace inherited by children of an already-created DOM parent. */
export function resolveParentRenderNamespace(
  parent: Node | null | undefined,
  fallback: RenderNamespaceContext = null,
): RenderNamespaceContext {
  if (!parent || parent.nodeType !== 1) return fallback
  const element = parent as Element
  const namespace = element.namespaceURI
  if (namespace === SVG_NS) return resolveChildNamespace('svg', element)
  if (namespace === MATHML_NS) return resolveChildNamespace('mathml', element)
  return 'html'
}
