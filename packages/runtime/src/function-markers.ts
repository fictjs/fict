// Copies of the runtime in the same realm share the registries. A symbol
// marker can also arrive on an extensible getter from a different realm.
export const PROP_GETTER = /* @__PURE__ */ Symbol.for('fict:prop-getter')
const NON_REACTIVE = /* @__PURE__ */ Symbol.for('fict:non-reactive-fn')
const REACTIVE = /* @__PURE__ */ Symbol.for('fict:reactive-fn')
const CALLBACKS = /* @__PURE__ */ Symbol.for('fict:non-reactive-fn-registry')
const GETTERS = /* @__PURE__ */ Symbol.for('fict:reactive-fn-registry')
const PROPS = /* @__PURE__ */ Symbol.for('fict:prop-getter-registry')
type RegistryHost = typeof globalThis & Record<symbol, WeakSet<object> | undefined>

function callbacks(): WeakSet<object> {
  const host = globalThis as RegistryHost
  let registry = host[CALLBACKS]
  if (!registry) {
    registry = new WeakSet()
    host[CALLBACKS] = registry
  }
  return registry
}

export function propGetters(): WeakSet<object> {
  const host = globalThis as RegistryHost
  let registry = host[PROPS]
  if (!registry) {
    registry = new WeakSet()
    host[PROPS] = registry
  }
  return registry
}

function getters(): WeakSet<object> {
  const host = globalThis as RegistryHost
  let registry = host[GETTERS]
  if (!registry) {
    registry = new WeakSet()
    host[GETTERS] = registry
  }
  return registry
}

// Keep the symbol accesses specific to each marker. These checks run for
// every prop and callback, including ordinary unmarked event listeners.
export function isPropGetter(value: unknown): value is () => unknown {
  return (
    typeof value === 'function' &&
    (propGetters().has(value) ||
      (value as unknown as Record<symbol, unknown>)[PROP_GETTER] === true)
  )
}

export function isNonReactiveFn(value: unknown): boolean {
  return (
    typeof value === 'function' &&
    (callbacks().has(value) || (value as unknown as Record<symbol, unknown>)[NON_REACTIVE] === true)
  )
}

export function isExplicitReactiveFn(value: unknown): boolean {
  return (
    typeof value === 'function' &&
    (getters().has(value) || (value as unknown as Record<symbol, unknown>)[REACTIVE] === true)
  )
}

/** Keep callback and function-as-child props callable without adding an own property. */
export function nonReactive<T extends (...args: unknown[]) => unknown>(fn: T): T {
  callbacks().add(fn)
  return fn
}

/** Mark a zero-argument function as a reactive getter for manual bindings. */
export function reactive<T>(fn: () => T): () => T {
  getters().add(fn)
  if (Object.isExtensible(fn)) {
    try {
      ;(fn as typeof fn & { [REACTIVE]?: boolean })[REACTIVE] = true
    } catch {
      // The registry still covers getters with non-writable properties.
    }
  }
  return fn
}
