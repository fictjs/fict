import { isPropGetter } from './function-markers'
import { createPropsProxy, mergedPropsSources, unwrapProps } from './props'

// Rest operations and SSR snapshots copy own data properties. Ordinary
// prop access and merging do not need this materialization path.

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
  const layers: object[] = []
  const resolvedGetters = new Map<() => unknown, unknown>()
  collectSnapshotLayers(raw, layers, resolvedGetters)
  // A null-prototype key set follows the same index, string and symbol order as spread.
  const keys: Record<PropertyKey, true> = Object.create(null)
  const descriptors = layers.map(layer => {
    const entries = new Map<string | symbol, PropertyDescriptor>()
    for (const key of Reflect.ownKeys(layer)) {
      const descriptor = Object.getOwnPropertyDescriptor(layer, key)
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
        layer = layers[index]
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

function collectSnapshotLayers(
  source: unknown,
  layers: object[],
  resolvedGetters: Map<() => unknown, unknown>,
): void {
  const resolved = resolveSnapshotGetter(source, resolvedGetters)
  if (resolved == null) return

  const raw = unwrapProps(Object(resolved) as Record<string, unknown>)
  const sources = mergedPropsSources.get(raw)
  if (sources) {
    for (const nestedSource of sources) {
      collectSnapshotLayers(nestedSource, layers, resolvedGetters)
    }
    return
  }

  layers.push(raw)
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
  const out: Record<string | symbol, unknown> = {}
  const excludeSet = new Set(exclude)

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
