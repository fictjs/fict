import { ManagedEffect, mountManagedEffect, type Write } from './effect'
import { firstNeighbors, initialLink } from './initial-link'
import type { Link, ReactiveNode } from './signal'

// Keep the extra input on a distinct layout. Ordinary effects allocated
// before a list should neither reserve this slot nor force every row to
// grow a property backing store for it.
const SnapshotEffect = /* @__PURE__ */ (() => {
  class SnapshotEffect<T, S> extends ManagedEffect<T, S> implements Link {
    // A projection commonly reads just one source. Its first edge can use
    // the binding itself as the subscriber, with room to grow on either axis.
    version = -1
    dep: ReactiveNode = this
    prevSub: Link | undefined = undefined
    declare prevDep: Link | undefined
    declare nextDep: Link | undefined
    declare nextSub: Link | undefined
    // Reserve the cache slot on this layout. Repeated text bindings should
    // not allocate an extra property store on their first write.
    override previous: unknown = undefined

    get sub(): this {
      return this
    }

    get [initialLink](): Link | undefined {
      return this.version === -1 ? this : undefined
    }

    constructor(
      target: S,
      read: (input?: unknown) => T,
      write: Write<T, S>,
      public override input: unknown,
    ) {
      super(target, read, write)
    }

    override readValue(): T {
      const read = this.read!
      return read(this.input)
    }
  }

  Object.assign(SnapshotEffect.prototype, firstNeighbors)
  return SnapshotEffect
})()

/** A compiler-proven one-parameter reader shared by independent row owners. */
export function createSnapshotBinding<I, T, S extends object>(
  read: (item: I) => T,
  input: I,
  target: S,
  write: Write<T, S>,
): void {
  const node = new SnapshotEffect<T, S>(target, read as (input?: unknown) => T, write, input)
  mountManagedEffect(node, undefined, true, true)
}
