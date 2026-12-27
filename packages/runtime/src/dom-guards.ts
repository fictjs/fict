import { setActiveSub } from './signal'

function getOwnerDocument(value: unknown): Document | undefined {
  if (!value || typeof value !== 'object') return undefined
  try {
    const doc = (value as { ownerDocument?: Document | null }).ownerDocument
    return (
      doc ?? ((value as { nodeType?: unknown }).nodeType === 9 ? (value as Document) : undefined)
    )
  } catch {
    return undefined
  }
}

type DomConstructor<T> = abstract new (...args: never[]) => T

function hasCtor<T>(
  ownerDocument: Document | undefined,
  name: string,
): DomConstructor<T> | undefined {
  const fromView = (ownerDocument?.defaultView as Record<string, unknown> | null | undefined)?.[
    name
  ]
  if (typeof fromView === 'function') return fromView as unknown as DomConstructor<T>
  const fromGlobal = (globalThis as unknown as Record<string, unknown>)[name]
  return typeof fromGlobal === 'function' ? (fromGlobal as unknown as DomConstructor<T>) : undefined
}

function getDomBrandGetter<T>(
  ctor: DomConstructor<T>,
  property: string,
): ((this: object) => unknown) | undefined {
  for (
    let proto: object | null = ctor.prototype;
    proto;
    proto = Object.getPrototypeOf(proto) as object | null
  ) {
    const getter = Object.getOwnPropertyDescriptor(proto, property)?.get
    if (getter) return getter
  }
  return undefined
}

// Reject ordinary JSX records before invoking a throwing Web IDL getter
// without creating a dependency on a store's property-presence signal.
function mayBeNode(value: object): boolean {
  const previous = setActiveSub(undefined)
  try {
    return 'nodeType' in value
  } catch {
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
  expectedNodeType?: number,
): boolean | undefined {
  const ownerCtor = ownerDocument ? hasCtor<T>(ownerDocument, name) : undefined
  let valueCtor: DomConstructor<T> | undefined
  let foundBrandGetter = false

  for (let i = 0; i < 2; i++) {
    const ctor = i === 0 ? ownerCtor : (valueCtor = hasCtor<T>(getOwnerDocument(value), name))
    if (!ctor || (i === 1 && ctor === ownerCtor)) continue
    const getter = getDomBrandGetter(ctor, brandProperty)
    if (!getter) continue
    if (name === 'Node' && !foundBrandGetter && !mayBeNode(value)) return false
    foundBrandGetter = true
    try {
      const brand = getter.call(value)
      if (expectedNodeType === undefined || brand === expectedNodeType) return true
    } catch {
      // A native Web IDL getter rejects objects without the corresponding DOM brand.
    }
  }

  if (foundBrandGetter) return false
  if (valueCtor && value instanceof valueCtor) return true
  if (ownerCtor && ownerCtor !== valueCtor) return value instanceof ownerCtor
  return valueCtor ? false : undefined
}

function isNodeKind(
  value: unknown,
  ownerDocument: Document | undefined,
  name: string,
  nodeType: number,
): boolean {
  if (!value || typeof value !== 'object') return false
  const matches = matchesDomConstructor(value, ownerDocument, name, 'nodeType', nodeType)
  return matches !== undefined ? matches : (value as { nodeType?: unknown }).nodeType === nodeType
}

export function isNodeLike(value: unknown, ownerDocument?: Document): value is Node {
  if (!value || typeof value !== 'object') return false
  try {
    if (Array.isArray(value)) return false
  } catch {
    return false
  }
  const matches = matchesDomConstructor<Node>(value, ownerDocument, 'Node', 'nodeType')
  if (matches !== undefined) return matches
  return (
    typeof (value as { nodeType?: unknown }).nodeType === 'number' &&
    typeof (value as { nodeName?: unknown }).nodeName === 'string'
  )
}

export function isElementLike(value: unknown, ownerDocument?: Document): value is Element {
  return isNodeKind(value, ownerDocument, 'Element', 1)
}

export function isHTMLElementLike(value: unknown, ownerDocument?: Document): value is HTMLElement {
  if (!value || typeof value !== 'object') return false
  const matches = matchesDomConstructor<HTMLElement>(value, ownerDocument, 'HTMLElement', 'title')
  return matches !== undefined ? matches : isElementLike(value, ownerDocument) && 'style' in value
}

export function isDocumentFragmentLike(
  value: unknown,
  ownerDocument?: Document,
): value is DocumentFragment {
  return isNodeKind(value, ownerDocument, 'DocumentFragment', 11)
}

export function isCommentLike(value: unknown, ownerDocument?: Document): value is Comment {
  return isNodeKind(value, ownerDocument, 'Comment', 8)
}
