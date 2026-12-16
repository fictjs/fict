import {
  createPropertySignal,
  getSignalSubscriber,
  KeyedSignalMap,
  type KeyedSignal,
  type KeyedSignalIndex,
  type SignalAccessor,
} from './signal'

type Key = string | symbol
type PropertySignal<T> = KeyedSignal<Key, T>
const MAX_LINEAR_KEYS = 12

// A single observed key needs only a head pointer. Bound linear searches
// and preserve native Map iteration when truncation can run user code.
export class PropertySignals<T> implements KeyedSignalIndex<Key, T> {
  private head: PropertySignal<T> | undefined
  table?: KeyedSignalMap<Key, T>

  get(key: Key) {
    if (this.table) return this.table.get(key)
    let node = this.head
    while (node && node.key !== key) node = node.nextKey
    return node
  }

  insert(entry: PropertySignal<T>): PropertySignal<T> | undefined {
    if (this.table) return this.table.insert(entry)
    // A reentrant reader may have claimed the key. Check while finding
    // the insertion point so a miss only walks the list once here.
    let previous: PropertySignal<T> | undefined
    let current = this.head
    let count = 0
    while (current) {
      if (current.key === entry.key) return current
      previous = current
      current = current.nextKey
      count++
    }
    if (previous) previous.nextKey = entry
    else this.head = entry
    if (count >= MAX_LINEAR_KEYS) this.promote()
    return undefined
  }

  remove(entry: PropertySignal<T>): boolean {
    if (this.table) return this.table.remove(entry)
    let previous: PropertySignal<T> | undefined
    let current = this.head
    while (current && current !== entry) {
      previous = current
      current = current.nextKey
    }
    if (!current) return false
    if (previous) previous.nextKey = entry.nextKey
    else this.head = entry.nextKey
    // An expired observer can outlive the index until this flush ends.
    entry.nextKey = undefined
    return true
  }

  // Previously created signals keep using this index for final disposal.
  private promote() {
    const table = new KeyedSignalMap<Key, T>()
    let node = this.head
    while (node) {
      table.set(node.key, node)
      const next = node.nextKey
      node.nextKey = undefined
      node = next
    }
    this.head = undefined
    this.table = table
    return table
  }

  keys() {
    return (this.table ?? this.promote()).keys()
  }
}

export function signalsFor<T>(cache: WeakMap<object, PropertySignals<T>>, target: object) {
  let signals = cache.get(target)
  if (!signals) {
    signals = new PropertySignals()
    cache.set(target, signals)
  }
  // New nodes can use the native index directly after promotion.
  return signals.table ?? signals
}

interface StoreTracker<T> {
  track(target: object, key: Key, value: T): void
  get(target: object, key: Key): { signal: SignalAccessor<T>; readonly pendingValue: T } | undefined
  keys(target: object): Iterable<Key>
}

/** @internal Bridge for the fict package's $store proxy. No graph nodes escape the proxy. */
export function __fictCreateStoreTracker<T>(
  initialize?: (target: object, key: Key, value: T) => T,
): StoreTracker<T> {
  const cache = new WeakMap<object, PropertySignals<T>>()
  return {
    track(target, key, value) {
      if (!getSignalSubscriber()) return
      const signals = signalsFor(cache, target)
      let observer = signals.get(key)
      if (!observer) {
        const initial = initialize ? initialize(target, key, value) : value
        observer = createPropertySignal(signals, key, initial)
      }
      observer?.signal()
    },
    get: (target, key) => cache.get(target)?.get(key),
    keys: target => cache.get(target)?.keys() ?? [],
  }
}
