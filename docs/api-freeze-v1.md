# Fict v1.0 API Freeze Specification

This document defines the Fict v1.0 public API and the runtime helpers that
compiled code calls. The Core compatibility commitment applies throughout
the 1.x series. The stability levels below describe which changes each
surface allows.

## Table of Contents

- [API Stability Levels](#api-stability-levels)
- [1. Public User API (Tier 1 - Must Freeze)](#1-public-user-api-tier-1---must-freeze)
- [2. Compiler-Dependent API (Tier 2 - Internally Stable)](#2-compiler-dependent-api-tier-2---internally-stable)
- [3. Advanced/Extended API (Tier 3 - Optionally Frozen)](#3-advancedextended-api-tier-3---optionally-frozen)
- [4. Internal Implementation API (Not Frozen)](#4-internal-implementation-api-not-frozen)
- [5. Type Definitions (Must Freeze)](#5-type-definitions-must-freeze)
- [6. Compatibility Commitment](#6-compatibility-commitment)
- [7. Deprecation Policy](#7-deprecation-policy)

---

## API Stability Levels

| Level      | Marker          | Meaning                                | Change Policy                               |
| ---------- | --------------- | -------------------------------------- | ------------------------------------------- |
| **Tier 1** | `@public`       | User-facing public API                 | Frozen, no breaking changes                 |
| **Tier 2** | `@internal`     | Helpers depended on by compiler output | Signature stable, implementation may change |
| **Tier 3** | `@advanced`     | Advanced/extension APIs                | Keep stable when possible                   |
| **Tier 4** | `@experimental` | Experimental features                  | May change at any time                      |

---

## Package Surface Ownership

In the signatures below, local types without `export` describe parameter and
result shapes. You can use the APIs without importing these local types.

Fict exposes multiple package subpaths because compiler output, library authors,
and application code have different stability needs. v1.0 treats these as
separate surfaces:

| Surface                                                              | Owner / Audience                | Stability                                         |
| -------------------------------------------------------------------- | ------------------------------- | ------------------------------------------------- |
| `fict`                                                               | Application authors             | Tier 1 public API                                 |
| `fict/slim`                                                          | Application authors             | Tier 1 macros only                                |
| `fict/plus`                                                          | Application authors             | Tier 1 extended API                               |
| `fict/advanced`                                                      | Power users and library authors | Tier 3 advanced API                               |
| `fict/experimental/loader`                                           | SSR/resume Preview adopters     | Tier 4 Preview; excluded from the v1 freeze       |
| `fict/jsx-runtime`, `fict/jsx-dev-runtime`                           | JSX transform                   | Tier 1 JSX ABI                                    |
| `fict/internal`, `fict/internal/list`                                | Compiler-generated code         | Tier 2 compiler ABI, not user API                 |
| `@fictjs/runtime`                                                    | Low-level runtime integrators   | Tier 1 runtime API, no compiler macro             |
| `@fictjs/runtime/advanced`                                           | Runtime integrators             | Tier 3 advanced runtime API                       |
| `@fictjs/runtime/internal`, `./internal/list`                        | Compiler/generated runtime code | Tier 2 compiler ABI, not user API                 |
| `@fictjs/devtools`, `@fictjs/devtools/vite`, `@fictjs/devtools/core` | Fict-maintained tooling         | Internal distribution artifact; not v1 public API |

Rules:

1. `$state`, `$effect`, and `$async` are compiler macros owned by `fict` and `fict/slim`.
   They are not exported from `@fictjs/runtime`.
2. Manual getter markers such as `reactive`, `nonReactive`, `isReactive`, and
   `unwrap` live in `fict/advanced` and `@fictjs/runtime/advanced`; they are not
   part of the `fict` main entrypoint.
3. Internal subpaths are exported for module resolution, not for user source
   compatibility. They are a compiler ABI: generated output may import them, but
   hand-written application/library code must not.
4. The compiler should emit `fict/internal` when the source imports from `fict`,
   and `@fictjs/runtime/internal` when targeting the standalone runtime family.
5. DevTools paths are listed only to document protocol compatibility. Per
   [SCOPE.md](../SCOPE.md), `@fictjs/devtools` is a Changesets-ignored Internal
   distribution artifact, not part of the v1 public API freeze.
6. `fict/experimental/loader`, resumable compiler output, SSR snapshots, and
   `@fictjs/ssr/experimental` are outside this freeze and do not block Core 1.0.

---

## 1. Public User API (Tier 1 - Must Freeze)

These APIs are core interfaces used directly by users and must remain fully backward compatible across v1.x.

### 1.1 Reactivity Core

The named macro imports from `fict` and `fict/slim` have the same Tier 1 signatures.
The compiler erases them. An explicit `$async` declaration exposes the resolved
value from its synchronous producer. See the [async declaration contract](./async-declarations.md).

```typescript
export function $state<T>(initial: T): T
export function $effect(fn: () => void | (() => void)): void
export function $async<T extends Previous, Previous = T>(
  produce: (context: AsyncContext<Previous>) => T | PromiseLike<T> | AsyncIterable<T>,
): T
```

The timing of `$effect` is part of the contract. The first run starts after the DOM of the component is
mounted and its refs are set, in one registration order with `onMount`. Every later run starts after the
DOM bindings of the change. `createEffect` calls its callback at once, during setup. See the
[`$effect` reference](./api-reference.md#effect).

```typescript
// Source: @fictjs/runtime

// Computed/derived values
interface MemoOptions<T> {
  equals?: false | ((prev: T, next: T) => boolean)
  name?: string
  devToolsSource?: string
}
export function createMemo<T>(fn: () => T, options?: MemoOptions<T>): Memo<T>
export type Memo<T> = () => T

// Effects
interface EffectOptions {
  name?: string
  devToolsSource?: string
}
export function createEffect(fn: Effect, options?: EffectOptions): () => void
export type Effect = () => void | Cleanup

// Scheduling control
export function batch<T>(fn: () => T): T
export function untrack<T>(fn: () => T): T

// Transition API (priority scheduling)
export function startTransition(fn: () => void): void
export function useTransition(): [pending: () => boolean, start: (fn: () => unknown) => void]
export function useDeferredValue<T>(value: () => T): () => T
```

`useTransition` retains its tuple and callback signatures. Its pending accessor
now includes registered async graph work caused by synchronous callback updates,
in addition to a returned Promise. Causal scopes isolate overlapping transitions
and unrelated work. Resource readiness leases follow readers independently from
cache transport; hook-owner disposal ends pending scopes. Native `await` does not
implicitly preserve this callback context. See the
[async graph contract](./async-graph-contract.md#ownership-transitions-and-data-policy).

### 1.1.1 Deep Reactive Store

```typescript
// Source: fict (main entry)

// $store - deep reactive proxy object (recommended for users)
export function $store<T extends object>(initialValue: T): T
```

> **Note**: `createStore` is internal compiler/resume infrastructure and
> returns `[store, setStore]` with reconcile-based updates. Regular users should
> only use `$store`; docs and examples must not teach `createStore` as a second
> store model.

### 1.2 Lifecycle

```typescript
// Mount/teardown hooks
export function onMount(fn: () => void | Cleanup): void
export function onDestroy(fn: () => void): void
export function onCleanup(fn: () => void): void

// Root context
export function createRoot<T>(
  fn: () => T,
  options?: { inherit?: boolean },
): { value: T; dispose: () => void }
```

### 1.3 DOM Rendering

```typescript
// Main render entry
export function render(view: () => FictNode, container: HTMLElement): () => void

// Eager hydration of completed, compatible server output
type HydrationIssueCode =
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

export function hydrate(
  view: () => FictNode,
  container: HTMLElement,
  options?: HydrationOptions,
): () => void

// Element creation (normally compiler-generated)
export function createElement(node: FictNode): Node
```

> **Note**: `template(html: string): () => Node` is exported from `@fictjs/runtime/internal` for compiler use only.

### 1.4 Components

```typescript
// Fragment
export const Fragment: typeof import('fict/jsx-runtime').Fragment

// Error boundary
export function ErrorBoundary(props: {
  fallback: FictNode | ((error: unknown, reset: () => void) => FictNode)
  onError?: (error: unknown) => void
  resetKeys?: unknown | (() => unknown)
  children?: FictNode | FictNode[]
}): FictNode

// Suspense
export function Suspense(props: {
  fallback?: FictNode | ((error?: unknown) => FictNode)
  onResolve?: () => void
  onReject?: (error: unknown) => void
  resetKeys?: unknown | (() => unknown)
  children?: FictNode | FictNode[]
}): FictNode

export function createSuspenseToken(): SuspenseHandle
```

### 1.5 Ref

```typescript
export function createRef<T extends Element = HTMLElement>(): RefObject<T>

export interface RefObject<T extends Element = HTMLElement> {
  current: T | null
}

// The element is null when it is removed.
export type RefCallback<T extends Element = HTMLElement> = (element: T | null) => void
export type Ref<T extends Element = HTMLElement> = RefCallback<T> | RefObject<T>
```

### 1.6 Reactive Scopes

Import these helpers from `fict` or `fict/advanced`. The related `effectScope` helper is available from the advanced entry.

```typescript
export function createScope(): ReactiveScope
export function runInScope(flag: boolean | (() => boolean), fn: () => void): void

export interface ReactiveScope {
  run<T>(fn: () => T): T
  stop(): void
}
```

### 1.7 Props Utilities

```typescript
// Later sources take precedence. An undefined value falls back to earlier sources.
type MergeSource<T extends Record<string, unknown>> =
  | T
  | (() => unknown)
  | string
  | number
  | boolean
  | bigint
  | symbol

export function mergeProps<T extends readonly (object | null | undefined)[]>(
  ...sources: T
): MergedProps<T>
export function mergeProps<T extends Record<string, unknown>>(
  ...sources: (MergeSource<T> | null | undefined)[]
): Record<string, unknown>

// prop marks a reactive getter. keyed reads a property through a dynamic key.
type PropGetter<T> = (() => T) & { __fictProp: true }
interface PropOptions {
  unwrap?: boolean
}
export function prop<T>(getter: () => T, options?: PropOptions): PropGetter<T>
export function keyed<T, K extends string | number | symbol>(
  target: T | PropGetter<T>,
  key: K | (() => K),
  options?: PropOptions,
): PropGetter<unknown>
```

Use `mergeProps`, `prop` and `keyed` from `fict` or `@fictjs/runtime`.
The getter and options types above describe their signatures. Create a getter
with `prop` instead of setting its marker by hand.

### 1.8 Context API

```typescript
// Source: @fictjs/runtime (also exported from advanced)

// Create context
export function createContext<T>(defaultValue: T): Context<T>

// Get context value
export function useContext<T>(context: Context<T>): T

// Get context value through a read-only reactive accessor
export type ContextAccessor<T> = () => T
export function useContextAccessor<T>(context: Context<T>): ContextAccessor<T>

// Check whether a context exists
export function hasContext<T>(context: Context<T>): boolean

type ContextProvider<T> = (props: ProviderProps<T>) => FictNode

export interface Context<T> {
  readonly id: symbol
  readonly defaultValue: T
  Provider: ContextProvider<T>
  displayName?: string
}

export interface ProviderProps<T> extends BaseProps {
  value: T
}
```

> **Purpose**: The Context API passes data across component trees, supporting
> SSR isolation, multiple instances, and subtree overrides. `useContext`
> preserves setup-time snapshot compatibility, while `useContextAccessor` is
> the identity-preserving choice when a Provider value changes reactively.

---

## 2. Compiler-Dependent API (Tier 2 - Internally Stable)

These APIs are invoked by compiler-generated code. Although marked as internal, their **signatures and behavior must remain stable** because compiled user code depends on them. Implementation details may change, but interfaces may not.

Tier 2 is an ABI commitment for generated code, not an invitation to import
internal helpers by hand. User-written imports from `fict/internal` or
`@fictjs/runtime/internal` are outside the public API contract and may require
source changes on any minor version.

### 2.1 Compiler Helper Functions

```typescript
// Module: fict/internal or @fictjs/runtime/internal
// Note: These functions use a __ prefix to mark internal API

// ============================================================================
// Hook context management (for component state tracking)
// ============================================================================

export function __fictUseContext(): HookContext
export function __fictPushContext(): HookContext
export function __fictPopContext(): void
export function __fictResetContext(): void

// ============================================================================
// Hook primitives (compiler emits these for hooks)
// ============================================================================

export function __fictUseSignal<T>(
  ctx: HookContext,
  initial: T,
  optionsOrSlot?: number | SignalOptions<T>,
  slot?: number,
): SignalAccessor<T>
export function __fictUseMemo<T>(
  ctx: HookContext,
  fn: () => T,
  optionsOrSlot?: number | MemoOptions<T>,
  slot?: number,
): ComputedAccessor<T>
export function __fictUseAsyncMemo<T>(
  ctx: HookContext,
  produce: (context: AsyncContext<T>) => T | PromiseLike<T> | AsyncIterable<T>,
  optionsOrSlot?: number | AsyncMemoOptions,
  slot?: number,
): AsyncMemo<T>
// A setup statement that reads reactive state. It runs in its place.
export function __fictUseEffect(
  ctx: HookContext,
  fn: () => void,
  optionsOrSlot?: number | EffectOptions,
  slot?: number,
): void
// `$effect` in a component or hook. It starts after the mount.
export function __fictUsePostEffect(
  ctx: HookContext,
  fn: () => void,
  optionsOrSlot?: number | EffectOptions,
  slot?: number,
): void
// `$effect` anywhere else
export function createPostEffect(fn: Effect, options?: EffectOptions): () => void

// ============================================================================
// Rendering helpers
// ============================================================================

export function __fictRender<T>(ctx: HookContext, fn: () => T): T

// ============================================================================
// Props access (keep props destructuring reactive)
// ============================================================================

export function __fictProp<T>(getter: () => T, initialize?: boolean): () => T

export function __fictPropsRest<T extends Record<string, unknown>>(
  props: T,
  exclude: (string | number | symbol)[],
): Record<string, unknown>
```

### 2.2 DOM Binding Functions

The compiler passes accessors to the binding functions. The returned cleanup
releases that binding. `createConditional` takes the element factory before the
optional fallback. The first portal overload is also available on the main entry.

```typescript
type CreateElementFn = (node: FictNode) => Node
interface ConditionalBindingOptions {
  preserveFalsy?: boolean
  trackBranchReads?: boolean
}

export function bindText(textNode: Text, getValue: () => unknown, ownerOnly?: boolean): Cleanup

export function bindAttribute(
  el: Element,
  key: string,
  getValue: () => unknown,
  ownerOnly?: boolean,
): Cleanup

export function bindProperty(
  el: Element,
  key: string,
  getValue: () => unknown,
  ownerOnly?: boolean,
): Cleanup

export function bindClass(
  el: Element,
  getValue: () => string | Record<string, boolean> | null | undefined,
  ownerOnly?: boolean,
): Cleanup

export function bindStyle(
  el: Element,
  getValue: () => string | Record<string, string | number> | null | undefined,
  ownerOnly?: boolean,
): Cleanup

export function bindEvent(
  el: Element,
  eventName: string,
  handler: EventListenerOrEventListenerObject | null | undefined,
  options?: boolean | AddEventListenerOptions,
): Cleanup

export function bindRef(el: Element, ref: unknown, registerCleanup?: boolean): Cleanup

export function callEventHandler(
  handler: EventListenerOrEventListenerObject | null | undefined,
  event: Event,
  node?: EventTarget | null,
  data?: unknown,
  dataOnly?: boolean,
  plainThis?: boolean,
  hasDataOverride?: boolean,
): void

export function createConditional(
  condition: () => unknown,
  renderTrue: () => FictNode,
  createElementFn: CreateElementFn,
  renderFalse?: () => FictNode,
  startOverride?: Comment,
  endOverride?: Comment,
  options?: ConditionalBindingOptions,
): BindingHandle

export function createPortal(children: () => FictNode, target: Element | string): BindingHandle
export function createPortal(
  container: ParentNode & Node,
  render: () => FictNode,
  createElementFn: CreateElementFn,
): BindingHandle

export function insert(
  parent: ParentNode & Node,
  getValue: () => FictNode,
  markerOrCreateElement?: Node | CreateElementFn,
  createElementFn?: CreateElementFn,
): Cleanup
```

### 2.3 List Rendering

The `internal/list` entry exports `createKeyedList`, `toNodeArray` and
`KeyedListBinding`. The full internal entry also exports the DOM operations
below. The key function receives values. The row renderer receives signals.

```typescript
type ListKey = string | number
type ListNamespaceContext =
  | 'html'
  | 'svg'
  | 'mathml'
  | 'mathmlTextIntegration'
  | 'mathmlAnnotationXml'
  | 'parent'
  | null
  | undefined
type FineGrainedRenderItem<T> = (
  itemSig: Signal<T>,
  indexSig: Signal<number>,
  key: ListKey,
) => FictNode

export function createKeyedList<T>(
  getItems: () => T[],
  keyFn: (item: T, index: number) => string | number,
  renderItem: FineGrainedRenderItem<T>,
  needsIndex?: boolean,
  startMarker?: Comment,
  endMarker?: Comment,
  skipHoles?: boolean,
  namespace?: ListNamespaceContext,
  mapDispatch?: boolean,
): KeyedListBinding

export interface KeyedListBinding {
  marker: Comment | DocumentFragment
  startMarker: Comment
  endMarker: Comment
  flush?: () => void
  dispose: () => void
}

export function toNodeArray(node: Node | Node[] | unknown, ownerDocument?: Document): Node[]
export function moveNodesBefore(parent: Node, nodes: Node[], anchor: Node | null): void
export function removeNodes(nodes: Node[]): void
export function insertNodesBefore(
  parent: ParentNode & Node,
  nodes: Node[],
  anchor: Node | null,
  hydrated?: boolean,
): Node[]
export function reconcileArrays(parent: ParentNode, previous: Node[], next: Node[]): void
```

### 2.4 Event Delegation

```typescript
type EventHandlerTuple = [EventListenerOrEventListenerObject, unknown, string?]
export function delegateEvents(eventNames: string[], doc?: Document): void
export function clearDelegatedEvents(doc?: Document): void
export function addEventListener(
  node: Element,
  name: string,
  handler: EventListenerOrEventListenerObject | EventHandlerTuple | null | undefined,
  delegate?: boolean,
  options?: boolean | AddEventListenerOptions,
): void
```

### 2.5 Spread Props

```typescript
export function spread(
  node: Element,
  props?: Record<string, unknown> | (() => Record<string, unknown>),
  namespace?: boolean | 'mathml',
  skipChildren?: boolean,
  exclude?: readonly string[],
): Record<string, unknown>

export function assign(
  node: Element,
  props: Record<string, unknown>,
  namespace?: boolean | 'mathml',
  skipChildren?: boolean,
  prevProps?: Record<string, unknown>,
  skipRef?: boolean,
  excludedProps?: ReadonlySet<string>,
): void

export function classList(
  node: Element,
  value: Record<string, boolean> | null | undefined,
  prev?: Record<string, boolean>,
): Record<string, boolean>
```

### 2.6 Constants Referenced by the Compiler

The compiler and runtime share these constants via `@fictjs/runtime/internal` and `fict/internal`.

```typescript
// Source: @fictjs/runtime/internal

// Attributes that should use DOM property instead of attribute
export const Properties: Set<string>

// Child-related properties that should be set via property
export const ChildProperties: Set<string>

// Attribute name aliases (e.g., className -> class)
export const Aliases: Record<string, string>
export function getPropAlias(prop: string, tagName: string): string | undefined

// Boolean attributes (presence implies true)
export const BooleanAttributes: Set<string>

// SVG element names
export const SVGElements: Set<string>

// Namespace URIs for prefixed attributes
export const SVGNamespace: Record<string, string>

// Events using delegation
export const DelegatedEvents: Set<string>

// CSS properties that do not need units
export const UnitlessStyles: Set<string>
```

---

## 3. Advanced/Extended API (Tier 3 - Optionally Frozen)

These APIs target advanced use cases. We aim to keep them stable but minor non-breaking changes may occur in patch/minor releases.

### 3.0 Advanced Reactive Primitives

```typescript
// Source: @fictjs/runtime/advanced

// Signals - shared scalar/lightweight values across components (escape hatch)
interface SignalOptions<T> {
  equals?: false | ((prev: T, next: T) => boolean)
  name?: string
  devToolsSource?: string
}
export function createSignal<T>(initialValue: T, options?: SignalOptions<T>): Signal<T>
export type Signal<T> = {
  (value: T): void
  (): T
}

// Selector - fine-grained subscription optimization
export function createSelector<T, U = T>(
  source: () => T,
  fn?: (a: U, b: T) => boolean,
): (key: U) => boolean

// Effect scope - collect effects for batch disposal
export function effectScope(fn: () => void): () => void

// Render effect - synchronous effect for DOM updates
export function createRenderEffect(fn: Effect, options?: EffectOptions): () => void

// Explicit async computation; ordinary createMemo Promise values are unchanged.
// T is inferred from the result. `context.previous` has this type only when T is
// given explicitly, because an inferred T is not known yet inside the producer.
export function createAsyncMemo<T extends Previous, Previous = T>(
  produce: (context: AsyncContext<Previous>) => T | PromiseLike<T> | AsyncIterable<T>,
  options?: AsyncMemoOptions,
): AsyncMemo<T>

// Prepare all current inputs before replacing a committed effect.
export function createAsyncEffect<T>(
  prepare: () => T,
  commit: (value: T) => ReturnType<Effect>,
  options?: EffectOptions,
): () => void

// Mark manual low-level getter/callback intent
export function reactive<T>(fn: () => T): () => T
export function nonReactive<T extends (...args: never[]) => unknown>(fn: T): T
```

> **Note**: `createSignal` is an escape-hatch API, only for:
>
> - Module-level shared state
> - Custom hooks that must return a signal
> - Utility libraries / non-component code
>
> Prefer `$state` inside components; use `$store` for deep shared objects across components.

`createAsyncMemo` is exported by `fict/advanced` and `@fictjs/runtime/advanced`.
Its accessor reads a current value, `state()` reports readiness, and `latest()`
explicitly permits a previous success. `refresh()` starts a new evaluation;
`dispose()` ends its lifetime. `AsyncContext`, `AsyncMemoOptions`, `AsyncSnapshot`,
`AsyncPending`, `AsyncDisposedError`, and `AsyncEmptyError` belong to the same
advanced surface. See the [async contract](./async-graph-contract.md) for generation,
cancellation, and composition requirements and the implementation checklist for
integration qualification.

`createAsyncEffect` shares these advanced entry points. Its preparation is pure
and synchronous; its commit runs untracked after preparation succeeds. Each
commit owns its nested work and cleanup. Pending or failed preparations preserve
the previous commit until a current replacement or disposal.

#### Versioned Signals

Import these helpers from `fict/advanced` or `@fictjs/runtime/advanced`.

```typescript
export function createVersionedSignal<T>(
  initial: T,
  options?: VersionedSignalOptions<T>,
): VersionedSignal<T>

export interface VersionedSignal<T> {
  read: () => T
  write: (value: T) => void
  force: () => void
  peekVersion: () => number
  peekValue: () => T
}

export interface VersionedSignalOptions<T> {
  equals?: (a: T, b: T) => boolean
}
```

### 3.1 Binding Creation Helpers

These helpers are available on the advanced entry. `createTextBinding` creates
and returns a text node. `createShow` toggles the display of an existing element.

```typescript
type AttributeSetter = (el: Element, key: string, value: unknown) => void

export function createTextBinding(
  value: MaybeReactive<unknown>,
  owner?: Document | Node | null,
): Text

export function createChildBinding(
  parent: ParentNode & Node,
  getValue: () => FictNode,
  createElementFn: CreateElementFn,
): BindingHandle

export function createAttributeBinding(
  el: Element,
  key: string,
  value: MaybeReactive<unknown>,
  setter: AttributeSetter,
): void

export function createStyleBinding(
  el: Element,
  value: MaybeReactive<string | Record<string, string | number> | null | undefined>,
): void

export function createClassBinding(
  el: Element,
  value: MaybeReactive<string | Record<string, boolean> | null | undefined>,
): void

export function createShow(
  el: Element & { style: CSSStyleDeclaration },
  condition: () => boolean,
  displayValue?: string,
): void
```

### 3.2 Utility Functions

```typescript
// Check if a value is an explicitly marked reactive getter or runtime accessor
export function isReactive(value: unknown): value is () => unknown

// Unwrap explicit reactive values; plain functions are returned as values
export function unwrap<T>(value: MaybeReactive<T>): T
```

### 3.3 Debug/Dev Tools

```typescript
// DevTools hook (dev mode only)
export const FICT_DEVTOOLS_PROTOCOL_VERSION: number
export const FICT_DEVTOOLS_MIN_PROTOCOL_VERSION: number

export function getDevtoolsHook(): FictDevtoolsHook | undefined
export function isDevtoolsHookCompatible(hook: FictDevtoolsHook): boolean

export interface FictDevtoolsCompatibility {
  protocolVersion: number
  minRuntimeProtocol: number
  maxRuntimeProtocol: number
}

export interface FictDevtoolsHook {
  readonly devtools?: FictDevtoolsCompatibility
  onSignalCreate?(signal: SignalNode): void
  onSignalUpdate?(signal: SignalNode, oldValue: unknown, newValue: unknown): void
  onEffectCreate?(effect: EffectNode): void
  onEffectRun?(effect: EffectNode): void
  onComponentMount?(name: string, props: unknown): void
  onComponentUnmount?(name: string): void
}

// Cycle protection configuration
export function setCycleProtectionOptions(options: {
  enabled?: boolean
  maxFlushCyclesPerMicrotask?: number
  maxEffectRunsPerFlush?: number
  windowSize?: number
  highUsageRatio?: number
  maxRootReentrantDepth?: number
  enableWindowWarning?: boolean
  devMode?: boolean
  enableBackoffWarning?: boolean
  backoffWarningRatio?: number
}): void
```

---

## 4. Internal Implementation API (Not Frozen)

The following APIs are considered internal implementation details and **are not guaranteed** to be compatible across versions:

The first-party Resource implementation uses `__fictCreateAsyncSource`, its
`AsyncSource` type, and `__fictIsAsyncConsumer` from `@fictjs/runtime/internal`
(also mirrored by `fict/internal`). These align with the accompanying runtime
version. They are not application APIs or emitted compiler ABI promises. The
source owns shared readiness/generation state; Resource owns transport and cache
policy. Public async computations use `createAsyncMemo` instead.

```typescript
// Internal reactive node types (subject to change)
interface SignalNode<T> {
  /* internal implementation */
}
interface ComputedNode<T> {
  /* internal implementation */
}
interface EffectNode {
  /* internal implementation */
}
interface EffectScopeNode {
  /* internal implementation */
}

// Internal linking structures (subject to change)
interface Link {
  /* internal implementation */
}

// Lifecycle context (subject to change)
interface RootContext {
  /* internal implementation */
}

// Scheduler internals (subject to change)
// flush, scheduleMicroTask, queueEffect, etc.
```

---

## 5. Type Definitions (Must Freeze)

### 5.1 Core Types

```typescript
// Virtual node
export interface FictVNode {
  type: string | symbol | ((props: Record<string, unknown>) => FictNode)
  props: Record<string, unknown> | null
  key?: string | number | undefined
}

// Renderable node
export type FictNode =
  | FictVNode
  | FictNode[]
  | Node
  | string
  | number
  | bigint
  | boolean
  | null
  | undefined

// DOM element
export type DOMElement = Node

// Cleanup function
export type Cleanup = () => void

// Component type
export type Component<P = Record<string, unknown>> = (props: P & BaseProps) => FictNode

export interface BaseProps {
  key?: string | number
  children?: FictNode | FictNode[]
}

export type PropsWithChildren<P = unknown> = P & {
  children?: FictNode | FictNode[]
}
```

### 5.2 Reactive Types

The compiler uses these types through the `internal` entries.

```typescript
// Maybe reactive value
export type MaybeReactive<T> = T | (() => T)

// Binding handle
export interface BindingHandle {
  marker: Comment | DocumentFragment
  flush?: () => void
  dispose: Cleanup
}
```

### 5.3 Style and Class Names

Import these types from `fict` or `@fictjs/runtime`.

```typescript
export type StyleValue = string | number
export type CSSStyleObject = {
  [K in keyof CSSStyleDeclaration]?: StyleValue | null | undefined
} & Record<string, StyleValue | null | undefined>
export type StyleProp = string | CSSStyleObject | null | undefined

export type ClassObject = Record<string, boolean | undefined | null>
export type ClassProp = string | ClassObject | null | undefined
```

The `style` and `class` attributes accept these types and `false`.

### 5.4 Event Handling

```typescript
export type EventHandler<E extends Event = Event> = (event: E) => void

// The event of a handler attribute. `Target` is the element with the handler for
// events that do not bubble, text controls and value changes of a select, and
// `Element` otherwise.
export namespace JSX {
  export type TargetedEvent<CurrentTarget extends EventTarget, E = Event, Target = Element> = E & {
    readonly currentTarget: CurrentTarget
    readonly target: Target
  }
}

export interface ErrorInfo {
  source: 'render' | 'effect' | 'event' | 'renderChild' | 'cleanup'
  componentName?: string
  eventName?: string
}
```

### 5.5 Suspense

```typescript
interface SuspenseHandle {
  token: SuspenseToken
  resolve: () => void
  reject: (error: unknown) => void
}

export interface SuspenseToken {
  then: Promise<unknown>['then']
}
```

---

## 6. Compatibility Commitment

### v1.x Guarantees

1.  **Tier 1 API**: Signatures unchanged, behavior unchanged
2.  **Tier 2 API**: Signatures unchanged, internals may be optimized
3.  **Tier 3 API**: Kept stable when possible; changes will be noted in CHANGELOG
4.  **Type definitions**: Public types remain unchanged; internal types may expand

### Compiler Output Compatibility

Every 1.x compiler must emit Core code that runs on the 1.0 runtime and every later
1.x runtime. Every 1.x runtime must continue to execute earlier 1.x Core output.
This covers emitted imports, helper call signatures, and observable behavior.
A compiler minor that needs new functionality must emit a fallback using the
1.0 ABI. The release gate checks the Core import set against the frozen 1.0 list,
type-checks compiler helper calls from packed declarations, and replays the frozen
compiler and runtime fixtures. Preview output follows its own maturity contract.

### Internal DevTools Protocol Compatibility

`@fictjs/devtools` is an Internal distribution artifact, not part of the v1
public API freeze. When it is distributed, compatibility is governed by the hook
protocol it declares through `globalThis.__FICT_DEVTOOLS_HOOK__.devtools`.

Current protocol:

```typescript
export const FICT_DEVTOOLS_PROTOCOL_VERSION = 1
export const FICT_DEVTOOLS_MIN_PROTOCOL_VERSION = 1

interface FictDevtoolsCompatibility {
  protocolVersion: number
  minRuntimeProtocol: number
  maxRuntimeProtocol: number
}
```

Runtime behavior:

1. Hooks without a `devtools` compatibility block are treated as legacy
   development hooks and remain best-effort compatible before v1.0.
2. Hooks with a compatibility block are used only when the runtime hook protocol
   falls within `[minRuntimeProtocol, maxRuntimeProtocol]`.
3. Breaking hook shape changes require a new protocol version, not just a
   devtools package version bump.

---

## 7. Deprecation Policy

### Deprecation Process

1.  **Mark deprecated**: Use `@deprecated` JSDoc tag
2.  **Console warning**: Warn on first use in development mode
3.  **Documentation update**: Note in CHANGELOG and migration guide
4.  **Removal timeline**: Earliest removal in the next major (v2.0)

### Example

```typescript
/**
 * @deprecated Use createMemo instead
 * Will be removed in v2.0
 */
export const $memo = createMemo
```

---

## Appendix: API Export Matrix

### Runtime Combined Export Matrix (summary view)

> **Note:** This table is a compatibility-oriented union view across `fict`,
> `@fictjs/runtime`, `@fictjs/runtime/advanced`, and `@fictjs/runtime/internal`.
> It is **not** the literal main-entry export list. Use the subpath tables below
> for exact package/export boundaries.

| Export                               | Category   | Tier | Compiler Dependent |
| ------------------------------------ | ---------- | ---- | ------------------ |
| `createMemo`                         | Reactivity | 1    | Yes                |
| `createEffect`                       | Reactivity | 1    | Yes                |
| `batch`                              | Scheduling | 1    | No                 |
| `untrack`                            | Scheduling | 1    | No                 |
| `startTransition`                    | Scheduling | 1    | No                 |
| `useTransition`                      | Scheduling | 1    | No                 |
| `useDeferredValue`                   | Scheduling | 1    | No                 |
| `onMount`                            | Lifecycle  | 1    | No                 |
| `onDestroy`                          | Lifecycle  | 1    | Yes                |
| `onCleanup`                          | Lifecycle  | 1    | No                 |
| `createRoot`                         | Lifecycle  | 1    | No                 |
| `createRef`                          | Ref        | 1    | No                 |
| `render`                             | DOM        | 1    | No                 |
| `hydrate`                            | DOM        | 1    | No                 |
| `createElement`                      | DOM        | 1    | Yes                |
| `createPortal`                       | DOM        | 1    | No                 |
| `Fragment`                           | JSX        | 1    | Yes                |
| `ErrorBoundary`                      | Component  | 1    | No                 |
| `Suspense`                           | Component  | 1    | No                 |
| `createSuspenseToken`                | Component  | 1    | No                 |
| `createContext`                      | Context    | 1    | No                 |
| `useContext`                         | Context    | 1    | No                 |
| `useContextAccessor`                 | Context    | 1    | No                 |
| `hasContext`                         | Context    | 1    | No                 |
| `mergeProps`                         | Props      | 1    | Yes                |
| `prop`                               | Props      | 1    | Yes                |
| `keyed`                              | Props      | 1    | No                 |
| `__fictProp`                         | Internal   | 2    | Yes                |
| `__fictPropsRest`                    | Internal   | 2    | Yes                |
| `__fictUseContext`                   | Internal   | 2    | Yes                |
| `__fictPushContext`                  | Internal   | 2    | Yes                |
| `__fictPopContext`                   | Internal   | 2    | Yes                |
| `__fictUseSignal`                    | Internal   | 2    | Yes                |
| `__fictUseMemo`                      | Internal   | 2    | Yes                |
| `__fictUseEffect`                    | Internal   | 2    | Yes                |
| `__fictUsePostEffect`                | Internal   | 2    | Yes                |
| `createPostEffect`                   | Internal   | 2    | Yes                |
| `__fictRender`                       | Internal   | 2    | Yes                |
| `__fictResetContext`                 | Internal   | 2    | Yes                |
| `bindText`                           | Binding    | 2    | Yes                |
| `bindAttribute`                      | Binding    | 2    | Yes                |
| `bindProperty`                       | Binding    | 2    | Yes                |
| `bindClass`                          | Binding    | 2    | Yes                |
| `bindStyle`                          | Binding    | 2    | Yes                |
| `bindEvent`                          | Binding    | 2    | Yes                |
| `bindRef`                            | Binding    | 2    | Yes                |
| `callEventHandler`                   | Binding    | 2    | Yes                |
| `insert`                             | Binding    | 2    | Yes                |
| `createConditional`                  | Binding    | 2    | Yes                |
| `createKeyedList`                    | List       | 2    | Yes                |
| `toNodeArray`                        | List       | 2    | Yes                |
| `delegateEvents`                     | Events     | 2    | Yes                |
| `spread`                             | Props      | 2    | No                 |
| `assign`                             | Props      | 2    | No                 |
| `classList`                          | Binding    | 2    | No                 |
| `createTextBinding`                  | Binding    | 3    | No                 |
| `createChildBinding`                 | Binding    | 3    | No                 |
| `createAttributeBinding`             | Binding    | 3    | No                 |
| `createStyleBinding`                 | Binding    | 3    | No                 |
| `createClassBinding`                 | Binding    | 3    | No                 |
| `createShow`                         | Binding    | 3    | No                 |
| `isReactive`                         | Utility    | 3    | No                 |
| `reactive`                           | Utility    | 3    | No                 |
| `nonReactive`                        | Utility    | 3    | No                 |
| `unwrap`                             | Utility    | 3    | No                 |
| `getDevtoolsHook`                    | Debug      | 3    | No                 |
| `isDevtoolsHookCompatible`           | Debug      | 3    | No                 |
| `FICT_DEVTOOLS_PROTOCOL_VERSION`     | Debug      | 3    | No                 |
| `FICT_DEVTOOLS_MIN_PROTOCOL_VERSION` | Debug      | 3    | No                 |
| `setCycleProtectionOptions`          | Debug      | 3    | No                 |

### `@fictjs/runtime/advanced` (Advanced API)

| Export                                                                           | Category   | Tier | Notes                             |
| -------------------------------------------------------------------------------- | ---------- | ---- | --------------------------------- |
| `createSignal`                                                                   | Reactivity | 3    | Cross-component escape hatch      |
| `createSelector`                                                                 | Reactivity | 3    | Fine-grained subscription         |
| `createScope`                                                                    | Scope      | 3    | Reactive scope management         |
| `runInScope`                                                                     | Scope      | 3    | Flag-driven scope (void)          |
| `effectScope`                                                                    | Scope      | 3    | Returns disposer                  |
| `createContext`                                                                  | Context    | 3    | Also in main entry                |
| `useContext`                                                                     | Context    | 3    | Also in main entry                |
| `useContextAccessor`                                                             | Context    | 3    | Also in main entry                |
| `hasContext`                                                                     | Context    | 3    | Also in main entry                |
| `createVersionedSignal`                                                          | Reactivity | 3    | Versioned signal                  |
| `createTextBinding`                                                              | Binding    | 3    | Advanced binding                  |
| `createChildBinding`                                                             | Binding    | 3    | Advanced binding                  |
| `createAttributeBinding`                                                         | Binding    | 3    | Advanced binding                  |
| `createStyleBinding`                                                             | Binding    | 3    | Advanced binding                  |
| `createClassBinding`                                                             | Binding    | 3    | Advanced binding                  |
| `createShow`                                                                     | Binding    | 3    | Advanced binding                  |
| `isReactive`                                                                     | Utility    | 3    | Detect explicit reactive getter   |
| `reactive`                                                                       | Utility    | 3    | Mark manual reactive getter       |
| `nonReactive`                                                                    | Utility    | 3    | Advanced callback marker          |
| `unwrap`                                                                         | Utility    | 3    | Unwrap explicit reactive value    |
| `getDevtoolsHook`                                                                | Debug      | 3    | DevTools hook                     |
| `isDevtoolsHookCompatible`                                                       | Debug      | 3    | Protocol compatibility check      |
| `FICT_DEVTOOLS_PROTOCOL_VERSION`                                                 | Debug      | 3    | Runtime hook protocol version     |
| `FICT_DEVTOOLS_MIN_PROTOCOL_VERSION`                                             | Debug      | 3    | Minimum supported hook protocol   |
| `setCycleProtectionOptions`                                                      | Debug      | 3    | Cycle protection config           |
| `createRenderEffect`                                                             | Effect     | 3    | Render effect                     |
| `createAsyncMemo`                                                                | Reactivity | 3    | Explicit async graph computation  |
| `createAsyncEffect`                                                              | Effect     | 3    | Prepare before replacing a commit |
| `AsyncDisposedError`, `AsyncEmptyError`                                          | Error      | 3    | Async protocol errors             |
| `AsyncMemo`, `AsyncMemoOptions`, `AsyncContext`, `AsyncSnapshot`, `AsyncPending` | Types      | 3    | Async computation contract        |

### `@fictjs/runtime/internal` (Compiler/Internal Use)

`fict/internal` mirrors this surface for applications that depend on the main
`fict` package. It is the canonical helper target for compiler output generated
from source that imports `fict`.

| Export              | Category   | Tier | Notes                                               |
| ------------------- | ---------- | ---- | --------------------------------------------------- |
| `createStore`       | Reactivity | 2    | Deep proxy + setStore reconciliation; internal-only |
| `createPropsProxy`  | Props      | 2    | Internal props proxy                                |
| `Properties`        | Constants  | 2    | DOM property list                                   |
| `ChildProperties`   | Constants  | 2    | Child property list                                 |
| `Aliases`           | Constants  | 2    | Attribute alias map                                 |
| `getPropAlias`      | Constants  | 2    | Get attribute alias                                 |
| `BooleanAttributes` | Constants  | 2    | Boolean attribute list                              |
| `SVGElements`       | Constants  | 2    | SVG element list                                    |
| `SVGNamespace`      | Constants  | 2    | SVG namespace                                       |
| `DelegatedEvents`   | Constants  | 2    | Delegated event list                                |
| `UnitlessStyles`    | Constants  | 2    | Unitless style list                                 |

### `fict/jsx-runtime`

JSX elements and components accept string and number keys. A component can use
its own props type without declaring `key`. The automatic JSX factories accept
the same key types in their third argument. To key a fragment, use
`<Fragment key={key}>` or `jsxs(Fragment, { children }, key)` with the shared
`Fragment` symbol.

`JSX.IntrinsicElements` types every element of the DOM library with its attributes
and events. New elements and attributes of the DOM, and attributes that were
missing, can be added in minor releases. Applications add their custom elements
with `declare module 'fict/jsx-runtime' { namespace JSX { … } }`.

| Export     | Category | Tier |
| ---------- | -------- | ---- |
| `jsx`      | JSX      | 1    |
| `jsxs`     | JSX      | 1    |
| `jsxDEV`   | JSX      | 1    |
| `Fragment` | JSX      | 1    |

### `fict/jsx-dev-runtime`

| Export     | Category | Tier |
| ---------- | -------- | ---- |
| `jsxDEV`   | JSX      | 1    |
| `jsx`      | JSX      | 1    |
| `jsxs`     | JSX      | 1    |
| `Fragment` | JSX      | 1    |

### Additional `fict` Main Entry Exports

| Export           | Category   | Tier | Notes                            |
| ---------------- | ---------- | ---- | -------------------------------- |
| `$state`         | Reactivity | 1    | Component state macro            |
| `$effect`        | Reactivity | 1    | Post-mount effect macro          |
| `$async`         | Reactivity | 1    | Async declaration macro          |
| `$store`         | Store      | 1    | Deep reactive store              |
| `$memo`          | Reactivity | 1    | Alias of createMemo              |
| `createSelector` | Reactivity | 1    | Convenience from advanced        |
| `createScope`    | Reactivity | 1    | Convenience from advanced        |
| `runInScope`     | Reactivity | 1    | Convenience from advanced (void) |

### `fict/plus`

| Export     | Category  | Tier |
| ---------- | --------- | ---- |
| `$store`   | Store     | 1    |
| `$memo`    | Memo      | 1    |
| `resource` | Async     | 1    |
| `lazy`     | Lazy load | 1    |

#### `fict/plus` Detailed Type Definitions

```typescript
// ============================================================================
// $store - deep reactive proxy
// ============================================================================

/**
 * Create a deep reactive proxy object.
 * $store is the canonical public deep-store API. createStore is internal
 * compiler/resume infrastructure and is not user-facing.
 */
export function $store<T extends object>(initialValue: T): T

// ============================================================================
// resource - async resource management
// ============================================================================

export interface ResourceResult<T> {
  /** Get data (throws promise when suspense is enabled and not loaded) */
  readonly data: T | undefined
  /** Whether loading */
  readonly loading: boolean
  /** Load error */
  readonly error: unknown
  /** Manually refresh data */
  refresh: () => void
}

export interface ResourceCacheOptions {
  /** Cache mode: 'memory' uses memory cache; 'none' disables cache */
  mode?: 'memory' | 'none'
  /** SSR cache ownership. Defaults to a separate cache per request. */
  scope?: 'request' | 'shared'
  /** Cache TTL in milliseconds */
  ttlMs?: number
  /** Serve stale data while refreshing in background */
  staleWhileRevalidate?: boolean
  /** Whether to cache error results */
  cacheErrors?: boolean
  /** Maximum cached entries. Defaults to 256. */
  maxEntries?: number
}

export interface ResourceOptions<T, Args> {
  /** Custom cache key (value or function) */
  key?: ((args: Args) => unknown) | NonNullable<unknown> | null | undefined
  /** Async fetcher */
  fetch: (ctx: { signal: AbortSignal }, args: Args) => Promise<T>
  /** Enable Suspense mode */
  suspense?: boolean
  /** Cache config */
  cache?: ResourceCacheOptions
  /** Reset token value or explicitly marked getter (forces refresh on change) */
  reset?: unknown | (() => unknown)
}

export interface Resource<T, Args> {
  /** Read resource with static args or an explicitly marked reactive getter */
  read(args: (() => Args) | Args): ResourceResult<T>
  /** Invalidate cache */
  invalidate(key?: unknown): void
  /** Prefetch data */
  prefetch(args: Args, keyOverride?: unknown): void
  /** Optimistically update cached data */
  mutate(
    args: (() => Args) | Args,
    value: T | ((prev: T | undefined) => T),
    options?: { key?: unknown; revalidate?: boolean },
  ): void
}

/**
 * Create an async resource
 */
export function resource<T, Args = void>(
  optionsOrFetcher:
    | ((ctx: { signal: AbortSignal }, args: Args) => Promise<T>)
    | ResourceOptions<T, Args>,
): Resource<T, Args>

// ============================================================================
// lazy - lazy load component
// ============================================================================

export interface LazyModule<TProps> {
  default: Component<TProps>
}

export interface LazyOptions {
  maxRetries?: number
  retryDelay?: number
}

export interface LazyComponent<TProps> extends Component<TProps> {
  reset: () => void
  preload: () => Promise<void>
}

/**
 * Create a lazy-loaded component (used with Suspense)
 */
export function lazy<TProps = Record<string, unknown>>(
  loader: () => Promise<LazyModule<TProps> | Component<TProps>>,
  options?: LazyOptions,
): LazyComponent<TProps>
```

---

## Changelog

- **2026-12-25** aligned the freeze with the distributed declarations for macros,
  resource types, hydration, props, DOM bindings and keyed lists. The ABI tests
  now check overloads and compile representative calls from installed packages.
- **2026-12-23**: Corrected types that rejected documented uses
  - Handlers receive `JSX.TargetedEvent`; `JSX.IntrinsicElements` covers the DOM library
  - `$async` and `createAsyncMemo` infer their result from producers with a context
  - Components, `lazy()` and refs accept interface props and removed elements
- **2026-08-13**: Synchronized the freeze with shipped context and lazy APIs
  - Added `useContextAccessor` and `ContextAccessor`
  - Documented direct component results accepted by `lazy()` loaders
- **2026-01-11**: API tier adjustments
  - `createSignal` moved to `@fictjs/runtime/advanced` (escape hatch)
  - Added Context API (`createContext`, `useContext`, `hasContext`)
  - Removed `useProp`
  - Added `@fictjs/runtime/advanced` export table
- **2025-01-10**: Initial API freeze specification created
