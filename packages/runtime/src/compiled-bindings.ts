// Only compiled templates use these bindings. Direct VNode writes share the
// caches and property semantics in binding.ts without loading the compiler ABI.
import {
  attributeCache,
  classList,
  writeStringClass,
  setAttr,
  setProp,
  syncFormAttribute,
  setBooleanAttribute,
  setClass,
  setText,
  setCustomElementProp,
} from './binding'
import { assertSimpleAttribute } from './dom-names'
import { createRenderBinding, createTargetBinding } from './effect'
import { syncSelectValue } from './select-value'
import { createSnapshotBinding } from './snapshot-effect'
import type { Cleanup, MaybeReactive } from './types'

/**
 * Bind a reactive value to an existing text node.
 * This is a convenience function for binding to existing DOM nodes.
 */
export function bindText(textNode: Text, getValue: () => unknown, ownerOnly = false): Cleanup {
  return createTargetBinding(getValue, textNode, setText, ownerOnly)
}

/**
 * Bind a reactive value to an element's attribute.
 */
export function bindAttribute(
  el: Element,
  key: string,
  getValue: () => unknown,
  ownerOnly = false,
): Cleanup {
  return createRenderBinding(getValue, next => setAttr(el, key, next), undefined, ownerOnly)
}

/**
 * Bind a reactive value to an explicitly boolean attribute.
 */
export function bindBooleanAttribute(
  el: Element,
  key: string,
  getValue: () => unknown,
  ownerOnly = false,
): Cleanup {
  return createRenderBinding(
    getValue,
    next => setBooleanAttribute(el, key, next),
    undefined,
    ownerOnly,
  )
}

/** @internal Compiled classList expressions use unmarked getters. Keep their previous
 * tokens separate from the element cache shared by class and className.
 */
export function __fictBindClassList(
  el: Element,
  value: MaybeReactive<Record<string, boolean> | null | undefined>,
  ownerOnly = false,
): void {
  if (typeof value === 'function') {
    let prev: Record<string, boolean> = {}
    createRenderBinding(
      value,
      next => {
        prev = classList(el, next, prev)
      },
      undefined,
      ownerOnly,
    )
  } else {
    classList(el, value)
  }
}

/** @internal A closed HTML leaf reads a string literal from its props.
 * Keep tracking, the attribute cache and failure boundary intact. The compiler
 * excludes namespaced attributes and custom elements. */
export function __fictBindStringAttribute(
  el: Element,
  key: string,
  read: () => string,
  ownerOnly = false,
): Cleanup {
  return createRenderBinding(
    read,
    value => {
      assertSimpleAttribute(key)
      const cache = attributeCache(el)
      const write = cache[key] !== value || el.getAttribute(key) !== value
      if (write) el.setAttribute(key, value)
      cache[key] = value
      if (write) syncFormAttribute(el, key)
    },
    undefined,
    ownerOnly,
  )
}

function writeTextProperty(el: Element, value: unknown, state: { previous: unknown }): void {
  const { previous } = state
  const next = value == null ? '' : value
  if (previous !== false && previous === value && el.textContent === next) return
  el.textContent = next as string
  // Option text supplies its value when the value attribute is absent.
  syncSelectValue(el)
  // Only string and nullish inputs can match the live text. Coercible
  // objects may change between reads and can retain arbitrary graphs.
  state.previous = value == null || typeof value === 'string' ? value : false
}

/** @internal The compiler hoists just the reader. Each call still gets
 * its own graph node, DOM target, previous value and cleanup scope. */
export function __fictRowText<T>(el: Element, read: (item: T) => unknown, item: T): void {
  createSnapshotBinding(read, item, el, writeTextProperty)
}

export function __fictRowClass<T>(
  el: Element,
  read: (item: T) => Parameters<typeof setClass>[1],
  item: T,
): void {
  createSnapshotBinding(read, item, el, setClass)
}

/** @internal Only a compiler-proven string projection can skip class maps. */
export function __fictRowStringClass<T>(el: Element, read: (item: T) => string, item: T): void {
  createSnapshotBinding(read, item, el, writeStringClass)
}

/**
 * Bind a reactive value to an element's property.
 */
export function bindProperty(
  el: Element,
  key: string,
  getValue: () => unknown,
  ownerOnly = false,
): Cleanup {
  if (key === 'textContent') {
    // A fixed property needs no per-element property dictionary. Keep property
    // coercion (including booleans/objects) distinct from JSX text formatting,
    // and check the live DOM so an external mutation is repaired on the next run.
    return createTargetBinding(getValue, el, writeTextProperty, ownerOnly)
  }
  return createRenderBinding(getValue, next => setProp(el, key, next), undefined, ownerOnly)
}

export function bindCustomElementProp(
  el: Element,
  key: string,
  getValue: () => unknown,
  ownerOnly = false,
): Cleanup {
  return createRenderBinding(
    getValue,
    next => setCustomElementProp(el, key, next),
    undefined,
    ownerOnly,
  )
}
