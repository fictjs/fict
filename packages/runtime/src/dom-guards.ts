import { setActiveSub } from './signal'

function getViewFromDocument(ownerDocument?: Document | null): (Window & typeof globalThis) | null {
  return (ownerDocument?.defaultView as (Window & typeof globalThis) | null | undefined) ?? null
}

function getOwnerDocument(value: unknown): Document | undefined {
  if (!value || typeof value !== 'object') return undefined
  try {
    const ownerDocument = (value as { ownerDocument?: Document | null }).ownerDocument
    if (ownerDocument) return ownerDocument
    return (value as { nodeType?: unknown }).nodeType === 9 ? (value as Document) : undefined
  } catch {
    return undefined
  }
}

type DomConstructor<T> = abstract new (...args: never[]) => T

function hasCtor<T>(
  ownerDocument: Document | undefined,
  name: string,
): DomConstructor<T> | undefined {
  const view = getViewFromDocument(ownerDocument)
  const fromView = view ? (view as unknown as Record<string, unknown>)[name] : undefined
  if (typeof fromView === 'function') return fromView as unknown as DomConstructor<T>
  const fromGlobal = (globalThis as unknown as Record<string, unknown>)[name]
  return typeof fromGlobal === 'function' ? (fromGlobal as unknown as DomConstructor<T>) : undefined
}

function getDomBrandGetter<T>(
  ctor: DomConstructor<T>,
  property: string,
): ((this: object) => unknown) | undefined {
  let prototype: object | null = ctor.prototype
  while (prototype) {
    const getter = Object.getOwnPropertyDescriptor(prototype, property)?.get
    if (getter) return getter
    prototype = Object.getPrototypeOf(prototype) as object | null
  }
  return undefined
}

// Reject ordinary JSX records before invoking a throwing Web IDL getter.
// A positive result still needs a brand check. This probe must not create
// a dependency on a store's property-presence signal.
function mayBeNode(value: object): boolean {
  const previous = setActiveSub(undefined)
  try {
    return 'nodeType' in value
  } catch {
    // A proxy may reject the probe.
    return true
  } finally {
    setActiveSub(previous)
  }
}

function matchesDomConstructor<T>(
  value: object,
  ownerDocument: Document | undefined,
  name: string,
  brandProperty: string,
  acceptsBrand: (brand: unknown) => boolean = () => true,
): boolean | undefined {
  // A Web IDL getter accepts branded nodes from other realms too. Try the
  // known host document first, avoiding an ownerDocument lookup on every node.
  // Server DOMs whose getters are realm-specific still get the value's realm.
  const ownerCtor = ownerDocument ? hasCtor<T>(ownerDocument, name) : undefined
  let valueCtor: DomConstructor<T> | undefined

  let foundBrandGetter = false

  // There are at most two constructors. Avoid allocating a Set and three
  // arrays for every DOM node tested while keeping both realm checks.
  for (let i = 0; i < 2; i++) {
    const ctor = i === 0 ? ownerCtor : (valueCtor = hasCtor<T>(getOwnerDocument(value), name))
    if (!ctor || (i === 1 && ctor === ownerCtor)) continue
    const getter = getDomBrandGetter(ctor, brandProperty)
    if (!getter) continue
    if (name === 'Node' && !foundBrandGetter && !mayBeNode(value)) return false
    foundBrandGetter = true
    try {
      if (acceptsBrand(getter.call(value))) return true
    } catch {
      // A native Web IDL getter rejects objects without the corresponding DOM brand.
    }
  }

  if (foundBrandGetter) return false
  if (valueCtor && value instanceof valueCtor) return true
  if (ownerCtor && ownerCtor !== valueCtor) return value instanceof ownerCtor
  return valueCtor ? false : undefined
}

export function isNodeLike(value: unknown, ownerDocument?: Document): value is Node {
  if (!value || typeof value !== 'object') return false
  // Array rows and VNode children are lists, never branded DOM nodes.
  // A native Node getter would throw for each one.
  try {
    if (Array.isArray(value)) return false
  } catch {
    // Array.isArray throws for a revoked proxy.
    return false
  }
  const matchesCtor = matchesDomConstructor<Node>(value, ownerDocument, 'Node', 'nodeType')
  if (matchesCtor !== undefined) return matchesCtor
  return (
    typeof (value as { nodeType?: unknown }).nodeType === 'number' &&
    typeof (value as { nodeName?: unknown }).nodeName === 'string'
  )
}

export function isElementLike(value: unknown, ownerDocument?: Document): value is Element {
  if (!value || typeof value !== 'object') return false
  const matchesCtor = matchesDomConstructor<Element>(
    value,
    ownerDocument,
    'Element',
    'nodeType',
    nodeType => nodeType === 1,
  )
  if (matchesCtor !== undefined) return matchesCtor
  return (value as { nodeType?: unknown }).nodeType === 1
}

export function isHTMLElementLike(value: unknown, ownerDocument?: Document): value is HTMLElement {
  if (!value || typeof value !== 'object') return false
  const matchesCtor = matchesDomConstructor<HTMLElement>(
    value,
    ownerDocument,
    'HTMLElement',
    'title',
  )
  if (matchesCtor !== undefined) return matchesCtor
  return isElementLike(value, ownerDocument) && 'style' in value
}

export function isDocumentFragmentLike(
  value: unknown,
  ownerDocument?: Document,
): value is DocumentFragment {
  if (!value || typeof value !== 'object') return false
  const matchesCtor = matchesDomConstructor<DocumentFragment>(
    value,
    ownerDocument,
    'DocumentFragment',
    'nodeType',
    nodeType => nodeType === 11,
  )
  if (matchesCtor !== undefined) return matchesCtor
  return (value as { nodeType?: unknown }).nodeType === 11
}

export function isCommentLike(value: unknown, ownerDocument?: Document): value is Comment {
  if (!value || typeof value !== 'object') return false
  const matchesCtor = matchesDomConstructor<Comment>(
    value,
    ownerDocument,
    'Comment',
    'nodeType',
    nodeType => nodeType === 8,
  )
  if (matchesCtor !== undefined) return matchesCtor
  return (value as { nodeType?: unknown }).nodeType === 8
}
