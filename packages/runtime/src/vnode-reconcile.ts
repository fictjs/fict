import { isNodeLike } from './dom-guards'
import { claims } from './hydration-claims'
import {
  allowMount,
  createRootContext,
  deferMount,
  destroyRoot,
  flushOnMount,
  flushDeferredMounts,
  currentRoot,
  withRootContext,
  type RootContext,
} from './lifecycle'
import { currentNodes, removeNodes, takeNodes, toNodeArray } from './node-ops'
import { __fictProp, createPropsProxy } from './props'
import { reconcileRange } from './reconcile'
import { tryRollback } from './rollback'
import { batch } from './scheduler'
import { syncSelectValue } from './select-value'
import {
  createScopeNode,
  finishRenderScope,
  setActiveSub,
  signal,
  untrack,
  type Signal,
} from './signal'
import type { FictNode, FictVNode } from './types'

// Components need stable prop accessors, while intrinsic elements need the raw
// current prop set (including additions/removals and event getter markers).
const propSources = new WeakMap<object, () => Record<string, unknown>>()
export const vnodePropSource = (props: object | null) => props && propSources.get(props)

function liveProps(read: () => FictVNode): Record<string, unknown> {
  const source = () => read().props ?? {}
  const getters = new Map<PropertyKey, () => unknown>()
  const getter = (key: PropertyKey) => {
    let value = getters.get(key)
    if (!value)
      getters.set(key, (value = __fictProp(() => Reflect.get(createPropsProxy(source()), key))))
    return value
  }
  const props = new Proxy(Object.create(null) as Record<string, unknown>, {
    get: (_, key) => getter(key),
    has: (_, key) => key in source(),
    ownKeys: () => Reflect.ownKeys(source()),
    getOwnPropertyDescriptor: (_, key) =>
      Object.prototype.hasOwnProperty.call(source(), key)
        ? { configurable: true, enumerable: true, get: getter(key) }
        : undefined,
  })
  propSources.set(props, source)
  return props
}

interface Block {
  vnode?: FictVNode
  value?: Signal<FictVNode>
  root?: RootContext
  start?: Comment
  end?: Comment
  /** Non-VNode values own a fixed list. VNodes own a live marker range. */
  nodes?: Node[]
}

// Common keys and sites are unique. Build a stack only on a second
// occurrence, preserving encounter order when consuming it.
type Matches = Block | Block[]

export interface VNodePlan {
  blocks: Block[]
  created: Block[]
  updates: Map<Block, FictVNode>
  committed?: boolean
}

function appendCurrentNodes(block: Block, nodes: Node[]): void {
  if (block.nodes) {
    for (const node of currentNodes(block.nodes)) nodes.push(node)
    return
  }
  const { start, end } = block
  if (!start || !end) return
  const offset = nodes.length
  for (let node: Node | null = start; node; node = node.nextSibling) {
    nodes.push(node)
    if (node === end) return
  }
  // A damaged range cannot claim arbitrary siblings after the start.
  nodes.length = offset
  nodes.push(start, end)
}

function retainAttached(nodes: Node[], parent: Node): void {
  let write = 0
  for (const node of nodes) {
    if (node.parentNode === parent) nodes[write++] = node
  }
  nodes.length = write
}

function disposeBlock(block: Block): void {
  const nodes: Node[] = block.nodes ?? []
  if (!block.nodes) appendCurrentNodes(block, nodes)
  try {
    if (block.root) destroyRoot(block.root)
  } finally {
    removeNodes(nodes)
  }
}

function disposeBlocks(blocks: Block[]): void {
  let failure: { error: unknown } | undefined
  for (const block of blocks) {
    try {
      disposeBlock(block)
    } catch (error) {
      failure ??= { error }
    }
  }
  if (failure) throw failure.error
}

function sameIdentity(a: FictVNode, b: FictVNode): boolean {
  return (
    a.type === b.type &&
    a.key === b.key &&
    a.__fictVNodeScope === b.__fictVNodeScope &&
    a.__fictVNodeSlot === b.__fictVNodeSlot &&
    (typeof a.type !== 'string' || a.props?.is === b.props?.is)
  )
}

/** A child range owns instances independently of its per-evaluation work. */
export function createVNodeReconciler(
  createElement: (node: FictNode) => Node,
  hostRoot: RootContext | undefined,
  owner: Document,
) {
  let blocks: Block[] = []
  let disposed = false
  const isDisposed = () => disposed
  let moving: Node[] | undefined
  const mount = (vnode: FictVNode): Block => {
    const root = createRootContext(hostRoot)
    const evaluationRoot = currentRoot
    root.ownerDocument = evaluationRoot?.ownerDocument ?? owner
    root.renderNamespace = evaluationRoot?.renderNamespace ?? root.renderNamespace
    const value = signal(vnode)
    const block: Block = { vnode, root, value }
    root.mountBoundary = {
      parent: root.mountBoundary,
      shouldDefer: deferMount,
    }
    const scope = createScopeNode()
    const previous = setActiveSub(scope)
    try {
      withRootContext(root, () => {
        let complete = false
        try {
          const render = () => createElement({ ...vnode, props: liveProps(value) })
          if (claims) {
            const range = claims.hydrateVNode(owner, render, content => toNodeArray(content, owner))
            block.start = range.start
            block.end = range.end
          } else {
            block.start = owner.createComment('fict:vnode-start')
            block.end = owner.createComment('fict:vnode-end')
            const fragment = owner.createDocumentFragment()
            fragment.append(block.start, ...toNodeArray(render(), owner), block.end)
          }
          complete = true
        } finally {
          finishRenderScope(scope, complete)
        }
      })
    } catch (error) {
      tryRollback(disposeBlock, block, '[fict] Failed to roll back a rejected VNode.')
      throw error
    } finally {
      setActiveSub(previous)
    }
    return block
  }

  return {
    prepare(value: FictNode): VNodePlan {
      const plan: VNodePlan = { blocks: [], created: [], updates: new Map() }
      let keyed: Map<string | number, Matches> | undefined
      let sites: Map<object, Map<number, Matches>> | undefined
      let repeated: Block[][] | undefined
      function indexBlock<K>(map: Map<K, Matches>, key: K, block: Block): void {
        const previous = map.get(key)
        if (Array.isArray(previous)) previous.push(block)
        else if (previous) {
          const matches = [previous, block]
          ;(repeated ??= []).push(matches)
          map.set(key, matches)
        } else map.set(key, block)
      }
      for (const block of blocks) {
        const key = block.vnode?.key
        if (key !== undefined) {
          indexBlock((keyed ??= new Map()), key, block)
        } else if (block.vnode?.__fictVNodeScope && block.vnode.__fictVNodeSlot !== undefined) {
          const { __fictVNodeScope: scope, __fictVNodeSlot: slot } = block.vnode
          let slots = sites?.get(scope)
          if (!slots) (sites ??= new Map()).set(scope, (slots = new Map()))
          indexBlock(slots, slot, block)
        }
      }
      if (repeated) for (const matches of repeated) matches.reverse()
      const values: FictNode[] = []
      const flatten = (node: FictNode): void => {
        if (Array.isArray(node)) {
          for (const child of node) flatten(child)
        } else if (node != null && typeof node !== 'boolean') {
          if (claims) claims.flattenHydrated(values, node)
          else values.push(node)
        }
      }
      flatten(value)
      try {
        for (const [index, node] of values.entries()) {
          if (
            typeof node === 'object' &&
            node !== null &&
            'type' in node &&
            !isNodeLike(node, owner)
          ) {
            const vnode = node as FictVNode
            let candidate: Block | undefined
            let matched = false
            if (vnode.key !== undefined) {
              const match = keyed?.get(vnode.key)
              if (Array.isArray(match)) {
                for (let i = match.length - 1; i >= 0; i--) {
                  if (sameIdentity(match[i]!.vnode!, vnode)) {
                    candidate = match[i]
                    matched = true
                    if (i === match.length - 1) match.pop()
                    else match.splice(i, 1)
                    break
                  }
                }
              } else candidate = match
            } else if (vnode.__fictVNodeScope && vnode.__fictVNodeSlot !== undefined) {
              // A conditional sibling must not change the identity of another
              // authored JSX site. Repeated occurrences of one site remain
              // positional, including unkeyed loops and dynamic component types.
              const slots = sites?.get(vnode.__fictVNodeScope)
              const occurrence = slots?.get(vnode.__fictVNodeSlot)
              if (Array.isArray(occurrence)) candidate = occurrence.pop()
              else if (occurrence) {
                candidate = occurrence
                slots!.delete(vnode.__fictVNodeSlot)
              }
            } else {
              candidate = blocks[index]
            }
            if (
              candidate?.vnode &&
              !plan.updates.has(candidate) &&
              (matched || sameIdentity(candidate.vnode, vnode))
            ) {
              plan.blocks.push(candidate)
              plan.updates.set(candidate, vnode)
            } else {
              const block = mount(vnode)
              plan.blocks.push(block)
              plan.created.push(block)
            }
          } else {
            plan.blocks.push({ nodes: toNodeArray(createElement(node), owner) })
          }
        }
      } catch (error) {
        for (const block of plan.created) if (block.root) block.root.rollingBack = true
        tryRollback(
          disposeBlocks,
          plan.created,
          '[fict] Failed to roll back a rejected VNode range.',
        )
        throw error
      }
      return plan
    },
    discard(plan: VNodePlan): void {
      if (!plan.committed) disposeBlocks(plan.created)
    },
    commit(plan: VNodePlan, marker: Node, hydrating: boolean): void {
      if (disposed) {
        disposeBlocks(plan.created)
        return
      }
      batch(() => {
        const parent = marker.parentNode
        const previous = blocks
        const stable =
          previous.length === plan.blocks.length &&
          previous.every(
            (block, i) =>
              block === plan.blocks[i] &&
              block.start?.parentNode === parent &&
              block.end?.parentNode === parent,
          )
        let previousNodes: Node[] | undefined
        if (parent && !hydrating && !stable) {
          previousNodes = []
          for (const block of previous) appendCurrentNodes(block, previousNodes)
          retainAttached(previousNodes, parent)
        }
        blocks = plan.blocks
        // The new blocks take their nodes first, so the old ones only remove what is left.
        for (const block of blocks) if (block.nodes) takeNodes(block.nodes)
        plan.committed = true
        let failure: { error: unknown } | undefined
        if (!stable) {
          for (const block of previous) {
            try {
              if (block.nodes) removeNodes(block.nodes)
              else if (!plan.updates.has(block) && block.root) destroyRoot(block.root)
            } catch (error) {
              failure ??= { error }
            }
          }
        }
        // A cleanup can dispose the owner. Its new blocks are already
        // gone, but reconciliation must still detach the obsolete ones.
        for (const [block, vnode] of plan.updates) {
          if (disposed) break
          block.vnode = vnode
          block.value!(vnode)
          // Advance the lazy signal even when this component has no prop
          // readers. Its old snapshot is needed only until cleanup ends.
          untrack(block.value!)
        }
        // Retained ranges already own their current contents. With no mounts
        // or removals there is no need to walk those subtrees to diff them.
        if (parent && !hydrating && stable && !disposed) syncSelectValue(parent)
        if (parent && previousNodes) {
          // A teardown can move a child between the snapshot and the commit.
          retainAttached(previousNodes, parent)
          previousNodes.push(marker)
          const nextNodes: Node[] = []
          for (const block of blocks) appendCurrentNodes(block, nextNodes)
          nextNodes.push(marker)
          moving = nextNodes
          try {
            reconcileRange(parent, previousNodes, nextNodes, isDisposed)
          } finally {
            moving = undefined
          }
        }
        for (const block of plan.created) {
          if (disposed) break
          try {
            const boundary = block.root!.mountBoundary!
            boundary.shouldDefer = allowMount
            flushDeferredMounts(boundary)
            flushOnMount(block.root!)
          } catch (error) {
            failure ??= { error }
          }
        }
        if (failure) throw failure.error
      })
    },
    dispose(): void {
      const current = blocks
      blocks = []
      disposed = true
      // Between host moves a block's markers can be in different parents.
      // Use the order captured before moving. Fixed values retain their
      // own ownership records. The caller owns the trailing marker.
      if (moving) {
        let offset = 0
        for (const block of current) {
          if (block.nodes) continue
          const start = moving.indexOf(block.start!, offset)
          offset = moving.indexOf(block.end!, start) + 1
          block.nodes = moving.slice(start, offset)
        }
      }
      disposeBlocks(current)
    },
  }
}
