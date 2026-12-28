// Compiled templates register indexed listeners alongside root cleanup.
// Keep snapshot registration and expansion out of ordinary DOM entry points.
import {
  directEvent,
  clearDelegatedSlot,
  invokeListener,
  delegateEvent,
  resolveDelegationDocument,
  setDelegatedListener,
  removeOwnedEvent,
  ROW_LISTENER,
  ROW_OWNER,
  EVENT_INPUT,
  rowListener,
  installRowListener,
  type InlineRow,
  type SnapshotEvent,
  type SnapshotDescriptor,
  type EventHandlerTuple,
  type RowTarget,
  type IndexedListener,
  type DelegatedHost,
} from './binding'
import {
  cleanupIndex,
  cleanupPosition,
  disposeRegistration,
  EVENT_CLEANUPS,
  unregisterCleanup,
} from './cleanup-list'
import { DelegatedEventNames } from './delegated-events'
import { currentRoot, registerRootCleanup, type RootContext } from './lifecycle'

let frozenRows: WeakMap<RowTarget, SnapshotEvent> | undefined

function expandRow(this: SnapshotDescriptor, host: InlineRow): SnapshotEvent {
  const frozen = Object.isFrozen(host)
  const saved = frozen && frozenRows?.get(host)
  if (saved) return saved
  const root = host[ROW_OWNER]!
  const entry = snapshotEntry(this, host, root, host[EVENT_INPUT])
  // A read must still work after Object.freeze. Such a target cannot
  // accept a replacement, or release its own properties during teardown.
  if (frozen) {
    ;(frozenRows ??= new WeakMap()).set(host, entry)
    return entry
  }
  const stack = root.cleanups
  // Unrelated early stops may already have compacted this stack.
  const position = cleanupPosition(stack, host[ROW_LISTENER], host)
  if (position >= 0) {
    stack[position] = entry
    entry[cleanupIndex] = position
  }
  const target: RowTarget = host
  target[EVENT_CLEANUPS] = entry
  target[ROW_LISTENER] = this.key
  host[EVENT_INPUT] = host[ROW_OWNER] = undefined
  return entry
}

function releaseRow(this: RowTarget): void {
  const descriptor = this[EVENT_CLEANUPS] as SnapshotDescriptor
  this[EVENT_CLEANUPS] = undefined
  this[ROW_LISTENER] = descriptor.key
  this[EVENT_INPUT] = this[ROW_OWNER] = undefined
  clearDelegatedSlot(this, descriptor.key, descriptor, true)
}

function readRowListener(this: RowTarget) {
  const slot = this[ROW_LISTENER]
  if (slot === undefined || typeof slot === 'object') return slot?.value
  const entry = directEvent(this)
  if (!entry || (typeof slot === 'string' && entry.key !== slot)) return
  if (entry.invoke === invokeListener) entry.invoke = invokeListener.bind(entry)
  return entry.invoke
}

// Only compiled snapshot events install this accessor. Ordinary delegated
// listeners can drop both the accessor and snapshot unlinking when bundled.
function createRowListener() {
  return {
    configurable: true,
    enumerable: true,
    get: readRowListener,
    set(this: RowTarget, value: EventListener | undefined) {
      // Replacing the property must not change the existing owner's slot.
      if (typeof this[ROW_LISTENER] === 'number') directEvent(this)
      const slot = this[ROW_LISTENER]
      if (typeof slot === 'string' && Object.getOwnPropertyDescriptor(this, slot)?.configurable) {
        Object.defineProperty(this, slot, { value, writable: true })
        this[ROW_LISTENER] = undefined
      } else {
        // A sealed target still supports assignments. Only non-configurable
        // properties can use side storage without outliving a deleted handler.
        this[ROW_LISTENER] = { value }
      }
    },
  }
}

function snapshotEntry(
  descriptor: SnapshotDescriptor,
  node: Element,
  rootRef: RootContext | undefined,
  item: unknown,
): SnapshotEvent {
  const entry: SnapshotEvent = Object.create(descriptor)
  entry.rootRef = rootRef
  entry.node = node
  entry[EVENT_INPUT] = item
  entry[cleanupIndex] = -1
  return entry
}

// A compiled handler can be its own root cleanup. Its stack position
// permits early replacement without retaining a listener or receiver.
function unlinkIndexedListener(this: IndexedListener): void {
  const index = this[cleanupIndex]
  if (index >= 0) {
    this[cleanupIndex] = -1
    // A forward effect pass can be traversing this list during destruction.
    // Its normal drain will pop the revoked registration.
    unregisterCleanup(this.rootRef, index, this)
  }
}

function releaseIndexedListener(this: IndexedListener): void {
  if (this[cleanupIndex] < 0) return
  this[cleanupIndex] = -1
  removeOwnedEvent(this)
}

function installDelegatedEntry(entry: IndexedListener): void {
  const { node, key, rootRef } = entry
  entry.invoke = invokeListener.bind(entry)
  setDelegatedListener(node as DelegatedHost, key, entry)
  if (rootRef) {
    entry[cleanupIndex] = rootRef.cleanups.length
    registerRootCleanup(entry)
  }
}

type TemplateGetter = () =>
  | EventListenerOrEventListenerObject
  | EventHandlerTuple
  | null
  | undefined

/** @internal A compiler-created getter for a delegated event in a closed
 * template. Read it at dispatch time, preserving the ordinary listener slot
 * and the registration root without a reactive marker or a group drain. */
export function __fictTemplateEvent(
  node: Element,
  eventName: string,
  handler: TemplateGetter,
): void {
  installTemplateEvent(node, eventName, handler, undefined)
}

/** @internal A delegated function literal has no listener options or getter.
 * Keep the authored function and its receiver without a forwarding closure. */
export function __fictDelegateEvent(
  node: Element,
  eventName: string,
  handler: EventListener,
): void {
  installTemplateEvent(node, eventName, undefined, handler)
}

function installTemplateEvent(
  node: Element,
  eventName: string,
  read: TemplateGetter | undefined,
  handler: EventListener | undefined,
): void {
  const rootRef = currentRoot
  const key = delegateEvent(eventName, resolveDelegationDocument(node, rootRef))
  installDelegatedEntry({
    node,
    key,
    eventName,
    rootRef,
    read,
    handler,
    [cleanupIndex]: -1,
    invoke: invokeListener,
    unlink: unlinkIndexedListener,
    [disposeRegistration]: releaseIndexedListener,
  })
}

// The compiler hoists the callback. Its key, data property and shared
// methods can serve every row without keeping old callbacks alive.
// Reuse only the latest built-in name per callback. Extracted listeners
// and earlier registrations keep their own descriptor when it changes.
// The weak table itself can outlive every handler from a large mount.
// Limit writes per table. A miss only rebuilds immutable metadata, never
// the registrations or invokers already attached to other nodes.
const DESCRIPTOR_CACHE_WRITES = 1024
let snapshotDescriptors: WeakMap<object, SnapshotDescriptor> | undefined
let descriptorWrites = 0

/** @internal Only a parameterless, void-returning delegated arrow
 * can be lowered here. Keep its snapshot on the registration so replacing
 * a listener never changes a previously extracted invoker. */
export function __fictRowEvent<T>(
  node: Element,
  eventName: string,
  handler: (item: T) => void,
  item: T,
): void {
  const rootRef = currentRoot
  let descriptor = snapshotDescriptors?.get(handler)
  if (!descriptor || descriptor.eventName !== eventName) {
    const key = `$$${eventName}`
    descriptor = {
      eventName,
      key,
      data: key + 'Data',
      expand: expandRow,
      unlink: unlinkIndexedListener,
      handler: handler as EventListener,
      invoke: invokeListener,
      [disposeRegistration]: releaseIndexedListener,
    }
    if ((DelegatedEventNames as readonly string[]).includes(eventName)) {
      if (!snapshotDescriptors || descriptorWrites >= DESCRIPTOR_CACHE_WRITES) {
        snapshotDescriptors = new WeakMap()
        descriptorWrites = 0
      }
      descriptorWrites++
      snapshotDescriptors.set(handler, descriptor)
    }
  }
  delegateEvent(eventName, resolveDelegationDocument(node, rootRef))
  const key = descriptor.key
  const host = node as RowTarget
  const data = descriptor.data
  if (
    rootRef &&
    !(EVENT_CLEANUPS in host) &&
    !(ROW_LISTENER in host) &&
    !(disposeRegistration in host) &&
    !(key in host) &&
    !(data in host) &&
    Object.isExtensible(host)
  ) {
    Object.defineProperty(host, key, rowListener ?? installRowListener(createRowListener()))
    host[data] = undefined
    // No registration object or per-element function until the first read.
    const row = host as InlineRow
    row[EVENT_CLEANUPS] = descriptor
    row[ROW_OWNER] = rootRef
    row[EVENT_INPUT] = item
    row[ROW_LISTENER] = rootRef.cleanups.length
    row[disposeRegistration] = releaseRow
    registerRootCleanup(row)
    return
  }
  installDelegatedEntry(snapshotEntry(descriptor, node, rootRef, item))
}
