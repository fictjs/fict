import {
  createKeyedSignal,
  getSignalSubscriber,
  type KeyedSignal,
  type KeyedSignalIndex,
  type SignalAccessor,
} from './signal'

type Key = string | symbol
type PropertySignal<T> = KeyedSignal<Key, T> & { nextKey?: PropertySignal<T> | undefined }
const MAX_LINEAR_KEYS = 12

// A single observed key needs only a head pointer. Bound linear searches
// and preserve native Map iteration when truncation can run user code.
export class PropertySignals<T> implements KeyedSignalIndex<Key, T> {
  private head: PropertySignal<T> | undefined
  table?: Map<Key, KeyedSignal<Key, T>>

  get(key: Key) {
    if (this.table) return this.table.get(key)
    let node = this.head
    while (node && node.key !== key) node = node.nextKey
    return node
  }

  set(key: Key, entry: PropertySignal<T>): void {
    if (this.table) this.table.set(key, entry)
    else this.replace(key, entry)
  }

  delete(key: Key): void {
    if (this.table) this.table.delete(key)
    else this.replace(key)
  }

  private replace(key: Key, entry?: PropertySignal<T>): void {
    let previous: PropertySignal<T> | undefined
    let current = this.head
    let count = 0
    while (current && current.key !== key) {
      previous = current
      current = current.nextKey
      count++
    }
    // Preserve insertion order and never keep a chain alive through an
    // expired signal (it may still be in the current flush).
    const tail = current?.nextKey
    if (current) current.nextKey = undefined
    if (entry) entry.nextKey = tail
    if (previous) previous.nextKey = entry ?? tail
    else this.head = entry ?? tail
    if (count >= MAX_LINEAR_KEYS && entry) this.promote()
  }

  // Previously created signals keep using this index for final disposal.
  private promote() {
    const table = new Map<Key, KeyedSignal<Key, T>>()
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
        observer = createKeyedSignal(signals, key, initial, Object.is)
      }
      observer.signal()
    },
    get: (target, key) => cache.get(target)?.get(key),
    keys: target => cache.get(target)?.keys() ?? [],
  }
}
