import type { DOMElement, FictNode } from './types'

export type HydrationIssueCode =
  | 'node_missing'
  | 'node_extra'
  | 'node_type_mismatch'
  | 'scope_type_mismatch'
  | 'text_mismatch'

export interface HydrationIssue {
  code: HydrationIssueCode
  message: string
  expected?: string
  actual?: string
  node?: Node | null
}

export type HydrationIssueHandler = (issue: HydrationIssue) => void

export interface HydrationOptions {
  onHydrationIssue?: HydrationIssueHandler | undefined
  strictHydration?: boolean | undefined
}

export interface HydrationClaims {
  active(): boolean
  hydrating(): boolean
  repair(token: object | null, fallbackNode: Node): Node
  abandonRepair(token: object | null): void
  getRepairToken(): object | null
  suppressClaims(token: object | null): () => void
  withoutClaims<T>(fn: () => T): T
  isFailure(value: unknown): boolean
  withHydration<T>(
    root: ParentNode & Node,
    fn: () => T,
    options?: HydrationOptions,
    inheritOptions?: boolean,
  ): T
  withHydrationRange<T>(
    start: Node | null,
    end: Node | null,
    owner: Document,
    fn: () => T,
    options?: HydrationOptions,
  ): T
  claimNodes(templateRoot: Node, fallback: () => Node): Node
  claimText(value: string, fallback: () => Text): Text
  claimPropertyContents(parent: Node): void
  claimComponent(
    metaId: string | undefined,
    ownerDocument: Document,
    claimInner: () => DOMElement,
  ): { claimed: DOMElement } | { repairToken: object | null }
  appendChildren(
    children: FictNode[],
    fragmentType: unknown,
    appendNode: (child: FictNode) => void,
  ): void
  claimSuspenseRange(): { start: Comment; end: Comment } | null
  claimChildRange(parent: Node): { start: Comment; end: Comment } | null
  claimVNodeRange(): { start: Comment; end: Comment } | null
  claimConditionalRange(): { start: Comment; end: Comment } | null
  claimErrorBoundaryRange(): { start: Comment; end: Comment } | null
  stripFailedMarker(range: { start: Comment; end: Comment }): boolean
  releaseRange(start: Node, end: Node): void
  hydrateChildRange(start: Node | null, end: Node | null, owner: Document, fn: () => void): void
  runInRange<T>(hydrate: boolean, start: Node, end: Node, owner: Document, fn: () => T): T
  hydrateVNode(
    owner: Document,
    render: () => FictNode,
    toNodes: (value: FictNode) => Node[],
  ): { start: Comment; end: Comment }
  flattenHydrated(values: FictNode[], node: FictNode): void
  hydratedRangeFragment(start: Comment, end: Comment): DocumentFragment
  hydrateFragment(owner: Document, render: () => void): DocumentFragment
}

export const HYDRATED_FRAGMENT_NODES = /* @__PURE__ */ Symbol.for('fict:hydration-fragment-nodes')
export const HYDRATED_TEMPLATE_NODE = /* @__PURE__ */ Symbol.for('fict:hydration-template-node')
/** The server puts the nodes of each compiled fragment between these comments. */
export const SLOT_START = 'fict:slot:start'
export const SLOT_END = 'fict:slot:end'

// Only hydration entry points install these operations. Keeping nested claims
// indirect lets client-only bundles discard all matching, logical path, and repair code.
// Store functions only: a suspended range can resume after the outer root
// exits, but no context or DOM node should survive through this table.
export let claims: HydrationClaims | undefined

export function setHydrationClaims(next: HydrationClaims): void {
  claims = next
}
