/**
 * Fict DOM Constants
 *
 * Property constants and configurations for DOM attribute handling.
 * Borrowed from dom-expressions for comprehensive DOM support.
 */

import { isDev } from './environment'
import { DelegatedEventNames } from './delegated-events'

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

export const BooleanAttributes = /* @__PURE__ */ new Set<string>(booleans)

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

export const Properties = /* @__PURE__ */ new Set<string>(properties)

// ============================================================================
// Child Properties
// ============================================================================

/**
 * Properties that represent children/content
 */
export const ChildProperties = /* @__PURE__ */ new Set<string>([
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
  httpEquiv: 'http-equiv',
  acceptCharset: 'accept-charset',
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
  if (!isDev || !Object.prototype.hasOwnProperty.call(PropAliases, prop)) return undefined
  const a = PropAliases[prop]
  if (typeof a === 'object') {
    return a[tagName] === 1 ? a['$'] : undefined
  }
  return a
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
export const DelegatedEvents = /* @__PURE__ */ new Set<string>(DelegatedEventNames)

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

export const SVGElements = /* @__PURE__ */ new Set<string>(svgElements)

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
  const prefix = qualifiedName.slice(0, colonIndex)
  if (!Object.prototype.hasOwnProperty.call(SVGNamespace, prefix)) return undefined
  const namespace = SVGNamespace[prefix]
  const localName = qualifiedName.slice(colonIndex + 1)
  if (!namespace || !localName) return undefined
  return { namespace, localName, qualifiedName }
}

function cssSpelling(property: string): string {
  return property.replace(/[A-Z]/g, letter => `-${letter.toLowerCase()}`)
}

let svgAliases: Record<string, string> | undefined

function createSVGAliases(): Record<string, string> {
  const aliases: Record<string, string> = Object.create(null)
  aliases.xmlnsXlink = 'xmlns:xlink'
  aliases.xlinkHref = 'xlink:href'
  // SVG attribute names are case-sensitive, unlike HTML ones.
  aliases.tabIndex = 'tabindex'
  aliases.crossOrigin = 'crossorigin'
  for (const name of [
    'strokeWidth',
    'strokeLinecap',
    'strokeLinejoin',
    'strokeDasharray',
    'strokeDashoffset',
    'strokeOpacity',
    'fillOpacity',
    'fillRule',
    'clipRule',
    'transformOrigin',
    'clipPath',
    'textAnchor',
    'dominantBaseline',
    'fontSize',
    'fontFamily',
    'fontWeight',
    'stopColor',
    'stopOpacity',
    'markerStart',
    'markerMid',
    'markerEnd',
    'vectorEffect',
    'alignmentBaseline',
    'baselineShift',
    'colorInterpolation',
    'colorInterpolationFilters',
    'floodColor',
    'floodOpacity',
    'fontSizeAdjust',
    'fontStretch',
    'fontStyle',
    'fontVariant',
    'imageRendering',
    'letterSpacing',
    'lightingColor',
    'maskType',
    'paintOrder',
    'pointerEvents',
    'shapeRendering',
    'strokeMiterlimit',
    'textDecoration',
    'textRendering',
    'unicodeBidi',
    'wordSpacing',
    'writingMode',
  ]) {
    aliases[name] = cssSpelling(name)
  }
  return aliases
}

export function normalizeSVGAttributeName(name: string): string {
  return (svgAliases ??= createSVGAliases())[name] ?? name
}

// ============================================================================
// Unitless CSS Properties
// ============================================================================

/**
 * CSS properties that don't need a unit (like 'px')
 */
let unitlessStyles: Set<string> | undefined

export function getUnitlessStyles(): Set<string> {
  if (unitlessStyles) return unitlessStyles
  const styles = new Set<string>()
  for (const name of [
    'animationIterationCount',
    'borderImageOutset',
    'borderImageSlice',
    'borderImageWidth',
    'boxFlex',
    'boxFlexGroup',
    'boxOrdinalGroup',
    'columnCount',
    'columns',
    'flex',
    'flexGrow',
    'flexPositive',
    'flexShrink',
    'flexNegative',
    'flexOrder',
    'gridRow',
    'gridRowEnd',
    'gridRowSpan',
    'gridRowStart',
    'gridColumn',
    'gridColumnEnd',
    'gridColumnSpan',
    'gridColumnStart',
    'fontWeight',
    'lineClamp',
    'lineHeight',
    'opacity',
    'order',
    'orphans',
    'tabSize',
    'widows',
    'zIndex',
    'zoom',
    'fillOpacity',
    'floodOpacity',
    'stopOpacity',
    'strokeDasharray',
    'strokeDashoffset',
    'strokeMiterlimit',
    'strokeOpacity',
    'strokeWidth',
  ]) {
    styles.add(name)
    styles.add(cssSpelling(name))
  }
  return (unitlessStyles = styles)
}

// Keep the mutable internal export and DOM writers on the same instance.
// Bundlers can omit this eager read when the set isn't imported.
export const UnitlessStyles = /* @__PURE__ */ getUnitlessStyles()
