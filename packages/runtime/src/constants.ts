/**
 * Fict DOM Constants
 *
 * Property constants and configurations for DOM attribute handling.
 * Borrowed from dom-expressions for comprehensive DOM support.
 */

import { DelegatedEventNames } from './delegated-events'

// Detect dev mode at runtime:
// 1. Check __DEV__ global (set by bundlers via define, e.g., Vite plugin sets this)
// 2. Check process.env.NODE_ENV (Node.js)
// Note: We cannot use import.meta.env here because import.meta is ES module syntax
// and will cause syntax errors when the code is bundled to CJS format.
const isDev =
  typeof __DEV__ !== 'undefined'
    ? __DEV__
    : typeof process !== 'undefined' && process.env?.NODE_ENV !== 'production'

// Keep the condition inline on large development-only tables. Production
// bundlers can fold a configured `__DEV__` before paying for their contents;
// a local alias is not propagated by all minifiers.

// ============================================================================
// Boolean Attributes
// ============================================================================

/**
 * Complete list of boolean attributes (lowercase)
 * These attributes are set as empty strings when true, removed when false
 */
const booleans = (
  typeof __DEV__ !== 'undefined'
    ? __DEV__
    : typeof process !== 'undefined' && process.env?.NODE_ENV !== 'production'
)
  ? [
      'allowfullscreen',
      'async',
      'alpha', // HTMLInputElement
      'autofocus', // HTMLElement prop
      'autoplay',
      'checked',
      'controls',
      'default',
      'disabled',
      'formnovalidate',
      'hidden', // HTMLElement prop
      'indeterminate',
      'inert', // HTMLElement prop
      'ismap',
      'loop',
      'multiple',
      'muted',
      'nomodule',
      'novalidate',
      'open',
      'playsinline',
      'readonly',
      'required',
      'reversed',
      'seamless', // HTMLIframeElement - non-standard
      'selected',
      // Experimental attributes
      'adauctionheaders',
      'browsingtopics',
      'credentialless',
      'defaultchecked',
      'defaultmuted',
      'defaultselected',
      'defer',
      'disablepictureinpicture',
      'disableremoteplayback',
      'preservespitch',
      'shadowrootclonable',
      'shadowrootcustomelementregistry',
      'shadowrootdelegatesfocus',
      'shadowrootserializable',
      'sharedstoragewritable',
    ]
  : []

export const BooleanAttributes = new Set<string>(booleans)

// ============================================================================
// Properties Set
// ============================================================================

/**
 * Properties that should be set via DOM property (not attribute)
 * Includes camelCase versions of boolean attributes
 */
const properties = (
  typeof __DEV__ !== 'undefined'
    ? __DEV__
    : typeof process !== 'undefined' && process.env?.NODE_ENV !== 'production'
)
  ? [
      // Core properties
      'className',
      'value',
      'defaultValue',

      // CamelCase booleans
      'readOnly',
      'noValidate',
      'formNoValidate',
      'isMap',
      'noModule',
      'playsInline',

      // Experimental (camelCase)
      'adAuctionHeaders',
      'allowFullscreen',
      'browsingTopics',
      'defaultChecked',
      'defaultMuted',
      'defaultSelected',
      'disablePictureInPicture',
      'disableRemotePlayback',
      'preservesPitch',
      'shadowRootClonable',
      'shadowRootCustomElementRegistry',
      'shadowRootDelegatesFocus',
      'shadowRootSerializable',
      'sharedStorageWritable',

      // All lowercase booleans
      ...booleans,
    ]
  : []

export const Properties = new Set<string>(properties)

// ============================================================================
// Child Properties
// ============================================================================

/**
 * Properties that represent children/content
 */
export const ChildProperties = new Set<string>([
  'innerHTML',
  'textContent',
  'innerText',
  'children',
])

// ============================================================================
// Property Aliases
// ============================================================================

/**
 * React compatibility aliases (className -> class)
 */
export const Aliases: Record<string, string> = {
  className: 'class',
  htmlFor: 'for',
}

/**
 * Element-specific property aliases
 * Maps lowercase attribute names to their camelCase property equivalents
 * Only for specific elements that have these properties
 */
const PropAliases: Record<string, string | { $: string; [tagName: string]: string | number }> = (
  typeof __DEV__ !== 'undefined'
    ? __DEV__
    : typeof process !== 'undefined' && process.env?.NODE_ENV !== 'production'
)
  ? {
      // Direct mapping
      class: 'className',

      // Element-specific mappings
      novalidate: {
        $: 'noValidate',
        FORM: 1,
      },
      formnovalidate: {
        $: 'formNoValidate',
        BUTTON: 1,
        INPUT: 1,
      },
      ismap: {
        $: 'isMap',
        IMG: 1,
      },
      nomodule: {
        $: 'noModule',
        SCRIPT: 1,
      },
      playsinline: {
        $: 'playsInline',
        VIDEO: 1,
      },
      readonly: {
        $: 'readOnly',
        INPUT: 1,
        TEXTAREA: 1,
      },

      // Experimental element-specific
      adauctionheaders: {
        $: 'adAuctionHeaders',
        IFRAME: 1,
      },
      allowfullscreen: {
        $: 'allowFullscreen',
        IFRAME: 1,
      },
      browsingtopics: {
        $: 'browsingTopics',
        IMG: 1,
      },
      defaultchecked: {
        $: 'defaultChecked',
        INPUT: 1,
      },
      defaultmuted: {
        $: 'defaultMuted',
        AUDIO: 1,
        VIDEO: 1,
      },
      defaultselected: {
        $: 'defaultSelected',
        OPTION: 1,
      },
      disablepictureinpicture: {
        $: 'disablePictureInPicture',
        VIDEO: 1,
      },
      disableremoteplayback: {
        $: 'disableRemotePlayback',
        AUDIO: 1,
        VIDEO: 1,
      },
      preservespitch: {
        $: 'preservesPitch',
        AUDIO: 1,
        VIDEO: 1,
      },
      shadowrootclonable: {
        $: 'shadowRootClonable',
        TEMPLATE: 1,
      },
      shadowrootdelegatesfocus: {
        $: 'shadowRootDelegatesFocus',
        TEMPLATE: 1,
      },
      shadowrootserializable: {
        $: 'shadowRootSerializable',
        TEMPLATE: 1,
      },
      sharedstoragewritable: {
        $: 'sharedStorageWritable',
        IFRAME: 1,
        IMG: 1,
      },
    }
  : {}

/**
 * Get the property alias for a given attribute and tag name
 */
export function getPropAlias(prop: string, tagName: string): string | undefined {
  if (!isDev) return undefined
  const a = PropAliases[prop]
  if (typeof a === 'object') {
    return a[tagName] ? a['$'] : undefined
  }
  return a
}

/** These HTML properties distinguish an omitted attribute from an explicit empty string. */
export function requiresAttributePresence(el: Element, prop: string, customized: boolean): boolean {
  const tag = el.localName
  if (
    !(prop === 'value' && tag === 'option') &&
    !(prop === 'href' && (tag === 'a' || tag === 'area' || tag === 'base' || tag === 'link'))
  )
    return false
  if (customized || el.hasAttribute('is')) {
    const builtin = Object.getPrototypeOf(el.ownerDocument.createElement(tag))
    for (
      let proto: object | null = el;
      proto && proto !== builtin;
      proto = Object.getPrototypeOf(proto)
    ) {
      if (Object.getOwnPropertyDescriptor(proto, prop)?.set) return false
    }
  }
  return true
}

// ============================================================================
// Event Delegation
// ============================================================================

/**
 * Symbol for storing delegated events on the document
 */
export const $$EVENTS = '_$FICT_DELEGATE'

/**
 * Events that should use event delegation for performance
 * These events bubble and are commonly used across many elements
 * Note: This must match the compiler's DelegatedEvents set
 */
export const DelegatedEvents = new Set<string>(DelegatedEventNames)

// ============================================================================
// SVG Support
// ============================================================================

/**
 * SVG element names (excluding common ones that overlap with HTML)
 */
const svgElements = (
  typeof __DEV__ !== 'undefined'
    ? __DEV__
    : typeof process !== 'undefined' && process.env?.NODE_ENV !== 'production'
)
  ? [
      'altGlyph',
      'altGlyphDef',
      'altGlyphItem',
      'animate',
      'animateColor',
      'animateMotion',
      'animateTransform',
      'circle',
      'clipPath',
      'color-profile',
      'cursor',
      'defs',
      'desc',
      'ellipse',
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
      'filter',
      'font',
      'font-face',
      'font-face-format',
      'font-face-name',
      'font-face-src',
      'font-face-uri',
      'foreignObject',
      'g',
      'glyph',
      'glyphRef',
      'hkern',
      'image',
      'line',
      'linearGradient',
      'marker',
      'mask',
      'metadata',
      'missing-glyph',
      'mpath',
      'path',
      'pattern',
      'polygon',
      'polyline',
      'radialGradient',
      'rect',
      'set',
      'stop',
      'svg',
      'switch',
      'symbol',
      'text',
      'textPath',
      'tref',
      'tspan',
      'use',
      'view',
      'vkern',
    ]
  : []

export const SVGElements = new Set<string>(svgElements)

/**
 * SVG attribute namespaces
 */
export const SVGNamespace: Record<string, string> = {
  xlink: 'http://www.w3.org/1999/xlink',
  xml: 'http://www.w3.org/XML/1998/namespace',
  xmlns: 'http://www.w3.org/2000/xmlns/',
}

export function resolveNamespacedAttribute(
  qualifiedName: string,
): { namespace: string; localName: string; qualifiedName: string } | undefined {
  const colonIndex = qualifiedName.indexOf(':')
  if (colonIndex <= 0) return undefined
  const namespace = SVGNamespace[qualifiedName.slice(0, colonIndex)]
  const localName = qualifiedName.slice(colonIndex + 1)
  if (!namespace || !localName) return undefined
  return { namespace, localName, qualifiedName }
}

export const SVGAttributeAliases: Record<string, string> = {
  xmlnsXlink: 'xmlns:xlink',
  strokeWidth: 'stroke-width',
  strokeLinecap: 'stroke-linecap',
  strokeLinejoin: 'stroke-linejoin',
  strokeDasharray: 'stroke-dasharray',
  strokeDashoffset: 'stroke-dashoffset',
  strokeOpacity: 'stroke-opacity',
  fillOpacity: 'fill-opacity',
  fillRule: 'fill-rule',
  clipRule: 'clip-rule',
  transformOrigin: 'transform-origin',
  clipPath: 'clip-path',
  textAnchor: 'text-anchor',
  dominantBaseline: 'dominant-baseline',
  fontSize: 'font-size',
  fontFamily: 'font-family',
  fontWeight: 'font-weight',
  xlinkHref: 'xlink:href',
  stopColor: 'stop-color',
  stopOpacity: 'stop-opacity',
  markerStart: 'marker-start',
  markerMid: 'marker-mid',
  markerEnd: 'marker-end',
  vectorEffect: 'vector-effect',
}

export function normalizeSVGAttributeName(name: string): string {
  return SVGAttributeAliases[name] ?? name
}

// ============================================================================
// Unitless CSS Properties
// ============================================================================

/**
 * CSS properties that don't need a unit (like 'px')
 */
const unitlessList = [
  'animationIterationCount',
  'animation-iteration-count',
  'borderImageOutset',
  'border-image-outset',
  'borderImageSlice',
  'border-image-slice',
  'borderImageWidth',
  'border-image-width',
  'boxFlex',
  'box-flex',
  'boxFlexGroup',
  'box-flex-group',
  'boxOrdinalGroup',
  'box-ordinal-group',
  'columnCount',
  'column-count',
  'columns',
  'flex',
  'flexGrow',
  'flex-grow',
  'flexPositive',
  'flex-positive',
  'flexShrink',
  'flex-shrink',
  'flexNegative',
  'flex-negative',
  'flexOrder',
  'flex-order',
  'gridRow',
  'grid-row',
  'gridRowEnd',
  'grid-row-end',
  'gridRowSpan',
  'grid-row-span',
  'gridRowStart',
  'grid-row-start',
  'gridColumn',
  'grid-column',
  'gridColumnEnd',
  'grid-column-end',
  'gridColumnSpan',
  'grid-column-span',
  'gridColumnStart',
  'grid-column-start',
  'fontWeight',
  'font-weight',
  'lineClamp',
  'line-clamp',
  'lineHeight',
  'line-height',
  'opacity',
  'order',
  'orphans',
  'tabSize',
  'tab-size',
  'widows',
  'zIndex',
  'z-index',
  'zoom',
  'fillOpacity',
  'fill-opacity',
  'floodOpacity',
  'flood-opacity',
  'stopOpacity',
  'stop-opacity',
  'strokeDasharray',
  'stroke-dasharray',
  'strokeDashoffset',
  'stroke-dashoffset',
  'strokeMiterlimit',
  'stroke-miterlimit',
  'strokeOpacity',
  'stroke-opacity',
  'strokeWidth',
  'stroke-width',
]

export const UnitlessStyles = new Set<string>(unitlessList)
