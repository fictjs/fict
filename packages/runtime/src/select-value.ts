// A controlled select can receive its value before its options exist. Keep
// the setter so option insertion/removal and value changes can apply it again.
let setters: WeakMap<Element, () => void> | undefined
let defaults: WeakMap<Element, () => void> | undefined

export function registerSelectDefaultSetter(select: Element, setter: () => void): void {
  ;(defaults ??= new WeakMap()).set(select, setter)
}

export function registerSelectValueSetter(select: Element, setter: () => void): void {
  ;(setters ??= new WeakMap()).set(select, setter)
}

export function syncSelectValue(node: Node | null): void {
  // Most text patches and list moves have no controlled select to repair.
  if (!setters && !defaults) return
  if (node?.nodeType === 3) node = node.parentNode
  while (node?.nodeType === 1) {
    const element = node as Element
    const name = element.localName
    if (name !== 'option' && name !== 'optgroup' && name !== 'select') return
    if (element.namespaceURI !== 'http://www.w3.org/1999/xhtml') return
    if (name === 'select') {
      defaults?.get(element)?.()
      setters?.get(element)?.()
      return
    }
    node = node.parentNode
  }
}
