import {
  createKeyedSignal,
  getSignalSubscriber,
  type KeyedSignal,
  type SignalAccessor,
} from './signal'

type Key = string | symbol
interface StoreTracker<T> {
  track(target: object, key: Key, value: T): void
  get(target: object, key: Key): { signal: SignalAccessor<T>; readonly pendingValue: T } | undefined
  keys(target: object): Iterable<Key>
}

/** @internal Bridge for the fict package's $store proxy. No graph nodes escape the proxy. */
export function __fictCreateStoreTracker<T>(
  initialize?: (target: object, key: Key, value: T) => T,
): StoreTracker<T> {
  const cache = new WeakMap<object, Map<Key, KeyedSignal<Key, T>>>()
  return {
    track(target, key, value) {
      if (!getSignalSubscriber()) return
      let signals = cache.get(target)
      if (!signals) {
        signals = new Map()
        cache.set(target, signals)
      }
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
