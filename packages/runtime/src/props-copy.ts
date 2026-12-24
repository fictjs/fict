import { isPropGetter } from './function-markers'
import { createPropsProxy, mergedPropsSources, proxyProps, unwrapProps } from './props'

// Keep the exclusions alongside the original JSX layers so snapshots do not
// need to resolve a dynamic source through the rest proxy once for each key.
const mergedRests = /* @__PURE__ */ new WeakMap<
  object,
  {
    source: Record<string, unknown>
    excluded: ReadonlySet<PropertyKey>
  }
>()

/**
 * Capture the current serializable values of component props for an SSR snapshot.
 *
 * Compiler-generated prop getters are runtime values, not callback props. Resolve
 * each marked getter exactly once while leaving every other function untouched so
 * the snapshot codec can omit callbacks without invoking them.
 *
 * @internal
 */
export function materializePropsForSnapshot<T extends Record<string, unknown>>(props: T): T {
  if (!props || typeof props !== 'object') {
    return props
  }

  const raw = unwrapProps(props)
  const snapshotProps = Object.create(Object.getPrototypeOf(raw)) as T
  const layers: SnapshotLayer[] = []
  const resolvedGetters = new Map<() => unknown, unknown>()
  collectSnapshotLayers(raw, layers, resolvedGetters)
  // A null-prototype key set follows the same index, string and symbol order as spread.
  const keys: Record<PropertyKey, true> = Object.create(null)
  const descriptors = layers.map(({ source, excluded }) => {
    const entries = new Map<string | symbol, PropertyDescriptor>()
    for (const key of Reflect.ownKeys(source)) {
      if (excluded?.has(key)) continue
      const descriptor = Object.getOwnPropertyDescriptor(source, key)
      if (descriptor?.enumerable) {
        entries.set(key, descriptor)
        keys[key] = true
      }
    }
    return entries
  })
  for (const key of Reflect.ownKeys(keys)) {
    let layer: object | undefined
    let descriptor: PropertyDescriptor | undefined
    for (let index = descriptors.length - 1; index >= 0; index--) {
      descriptor = descriptors[index]!.get(key)
      if (descriptor) {
        layer = layers[index]!.source
        break
      }
    }
    if (!descriptor || !layer) continue

    let value: unknown
    if ('value' in descriptor) {
      value = descriptor.value
    } else {
      value = Reflect.get(layer, key)
    }

    defineRestDataProperty(snapshotProps, key, resolveSnapshotGetter(value, resolvedGetters))
  }

  return snapshotProps
}

function resolveSnapshotGetter(
  value: unknown,
  resolvedGetters: Map<() => unknown, unknown>,
): unknown {
  if (!isPropGetter(value)) return value
  if (resolvedGetters.has(value)) return resolvedGetters.get(value)
  const resolved = value()
  resolvedGetters.set(value, resolved)
  return resolved
}

interface SnapshotLayer {
  source: object
  excluded: ReadonlySet<PropertyKey> | undefined
}

function collectSnapshotLayers(
  source: unknown,
  layers: SnapshotLayer[],
  resolvedGetters: Map<() => unknown, unknown>,
  excluded?: ReadonlySet<PropertyKey>,
): void {
  const resolved = resolveSnapshotGetter(source, resolvedGetters)
  if (resolved == null) return

  const raw = unwrapProps(Object(resolved) as Record<string, unknown>)
  const rest = mergedRests.get(raw)
  const sources = mergedPropsSources.get(rest?.source ?? raw)
  if (sources) {
    // Exclusions only apply to this layer, never to a sibling spread.
    const omitted =
      excluded && rest ? new Set([...excluded, ...rest.excluded]) : (excluded ?? rest?.excluded)
    for (const nestedSource of sources) {
      collectSnapshotLayers(nestedSource, layers, resolvedGetters, omitted)
    }
    return
  }

  layers.push({ source: raw, excluded })
}

/**
 * Create a rest-like props object while preserving prop getters.
 * Excludes the specified keys from the returned object.
 */
export function __fictPropsRest<T extends Record<string, unknown>>(
  props: T,
  exclude: (string | number | symbol)[],
): Record<string, unknown> {
  const raw = unwrapProps(props)
  const excludeSet = new Set(exclude)
  const parent = mergedRests.get(raw)
  if (parent || mergedPropsSources.has(raw)) {
    // A spread can change both the keys and which layer supplies a key.
    // Only JSX merge proxies have this contract. Ordinary rest stays a copy.
    const source = parent?.source ?? raw
    parent?.excluded.forEach(key => excludeSet.add(key))
    const rest = new Proxy({} as Record<string, unknown>, {
      get: (_, key) => (excludeSet.has(key) ? undefined : Reflect.get(source, key)),
      has: (_, key) => !excludeSet.has(key) && Reflect.has(source, key),
      ownKeys: () => Reflect.ownKeys(source).filter(key => !excludeSet.has(key)),
      getOwnPropertyDescriptor: (_, key) =>
        excludeSet.has(key) ? undefined : Reflect.getOwnPropertyDescriptor(source, key),
    })
    mergedRests.set(rest, { source, excluded: excludeSet })
    return proxyProps(rest)
  }

  const out: Record<string | symbol, unknown> = {}
  for (const key of Reflect.ownKeys(raw)) {
    if (excludeSet.has(key)) continue
    if (!Object.prototype.propertyIsEnumerable.call(raw, key)) continue
    defineRestDataProperty(out, key, (raw as Record<string | symbol, unknown>)[key])
  }

  // Wrap in props proxy so getters remain lazy when accessed via rest
  return createPropsProxy(out as Record<string, unknown>)
}

function defineRestDataProperty(
  target: Record<string | symbol, unknown>,
  key: string | symbol,
  value: unknown,
): void {
  Object.defineProperty(target, key, {
    value,
    enumerable: true,
    configurable: true,
    writable: true,
  })
}

export function __fictObjectRest<T extends object>(
  source: T,
  exclude: (string | number | symbol)[],
): Record<string | symbol, unknown> {
  if (source == null) {
    throw new TypeError('Cannot destructure null or undefined')
  }

  const raw = Object(source) as Record<string | symbol, unknown>
  const out: Record<string | symbol, unknown> = {}
  const excludeSet = new Set(exclude)

  for (const key of Object.keys(raw)) {
    if (excludeSet.has(key)) continue
    defineRestDataProperty(out, key, raw[key])
  }

  for (const key of Object.getOwnPropertySymbols(raw)) {
    if (excludeSet.has(key)) continue
    if (!Object.prototype.propertyIsEnumerable.call(raw, key)) continue
    defineRestDataProperty(out, key, raw[key])
  }

  return out
}
