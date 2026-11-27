# @fictjs/runtime

## 1.0.0-rc.0

### Major Changes

- 824b9c1: Freeze the Core 1.x public API and compiler ABI. Upgrade the Core packages together.
  Applications using SSR, the router, or the webpack adapter should upgrade those
  companions to the 0.37 line in the same install.

  This release includes the fixes reviewed since 0.36.0. The runtime preserves list
  mount ordering, conditional scope identity, controlled form state, hydration ranges,
  and Suspense updates. The compiler preserves logical and fragment rendering semantics,
  reactive event dispatch, and immutable array provenance, and tightens hook and escape
  diagnostics. See `docs/bug-review-2026-11-10.md` for the itemized regressions.
  An option with an explicit empty value keeps that value when its label is rendered.
  Links retain their navigation destination when their click handler removes the owning VNode.
  Removing an HTML link destination clears its href attribute in production builds.
  A once event handler stays consumed across unrelated prop updates. Replacing handlers
  reuses their disposal registrations.
  TypeScript accepts string and number keys on components with application-defined props.
- Live VNodes respect later spread overrides, restore the underlying props on disposal, and call customized built-in setters. Controlled selects synchronize once per option update. Falsy event handlers release listeners. Direct JSX factory calls infer the component props.
- Independent spreads retain shared refs, detached link destinations, and label associations. Consumed once handlers stay inactive after a temporary override. Imperatively created customized built-ins receive reflected values through their setters. Repeated boolean attribute writes restore external DOM changes.

## 0.36.0

### Minor Changes

- fix

## 0.35.0

### Minor Changes

- fix

## 0.34.0

### Patch Changes

- Preserve nested resumable component hosts and their server-rendered children when hydrating a
  compiled insert marker, avoiding duplicate client nodes and premature child rendering.
- Claim existing DOM nodes when hydrating generic intrinsic VNode trees, preserving nested
  resumable hosts and DOM identity instead of replacing the server-rendered subtree.

## 0.33.0

### Minor Changes

- Resolve resumable scopes by their module-qualified `data-fict-t` component identity before
  legacy QRL aliases, preventing components with colliding bundled resume exports from resuming
  through the wrong function while retaining compatibility fallbacks.

## 0.32.0

### Minor Changes

- 8d78aa9: Unify framework and router lazy components around preload, reset, retry, and
  Suspense semantics, including compatibility with legacy router lazy markers.
  Deprecate the router-specific resource helper in favor of `fict/plus` and add
  request cancellation to the retained compatibility implementation.
- 8d78aa9: Add `useContextAccessor` and keep Provider value updates fine-grained without
  silently freezing existing `useContext` consumers. Accessor/effect consumers
  retain descendant state and DOM identity, while setup-time snapshots keep their
  legacy update behavior through compatibility replay.

### Patch Changes

- Keep non-disableable high-threshold effect-flush and root-reentry cycle guards in production,
  with bounded once-per-episode telemetry and queue recovery.
- Preserve native string coercion for raw-text JSX content and isolate component spread inputs so
  compiler-generated component properties cannot leak across instances.

## 0.31.0

## 0.30.1

## 0.30.0

## 0.29.0

## 0.28.0

### Breaking Changes

- **Preview resumability:** replace imports from `@fictjs/runtime/loader` with
  `@fictjs/runtime/experimental/loader`. The former subpath is no longer
  exported; loader options, migrations, diagnostics, and test helpers are now
  explicitly marked experimental.

### Minor Changes

- Fix `createSelector` with custom equality functions so every registered key
  whose selected state changes is notified. Shared key observers remain alive
  until their last owning root is disposed.
- Make compiler/resume store proxies track property presence independently from
  value reads, so deleting and recreating an own `undefined` key updates `in`
  subscribers without spuriously rerunning value-only subscribers.

### Patch Changes

- Apply reactive HTML `select.value` updates with native DOM string semantics:
  coerce once, preserve customized setters, select only the first duplicate,
  clear unmatched values, and repair externally changed duplicate/multiple
  selection even when the cached text is unchanged. Read-only server DOMs use
  the same first-match behavior for consistent SSR output.
- Stop adding overlapping delegated-event index signatures to the global DOM
  `Element` type, allowing strict external TypeScript consumers to check the
  published declarations with `skipLibCheck: false`.

## 0.27.0

### Breaking Changes

- **Preview — resumable SSR snapshots:** current writers emit schema v2, and
  `@fictjs/runtime/loader` now rejects missing-version and v1 snapshots by
  default.
  - Deploy and roll back the SSR writer, HTML/PPR caches, loader, manifest, QRL
    chunks, and external stream runtime as one compatibility unit. Purge
    derived HTML and document caches when switching builds.
  - For known legacy output, explicitly select `raw-props` for unversioned
    v0.5-v0.8 or v1 v0.9-v0.21 writers, and `encoded-props` for v1
    v0.22-v0.26 writers. The correct dialect cannot be inferred from payload
    bytes.
  - `onSnapshotRejected` runs once after the loader removes its resumable
    listeners, observers, and prefetch state; the application owns the CSR
    mount. `onSnapshotIssue` only reports diagnostics.

### Minor Changes

- Preserve the full v2 value model across scope slots and props, including
  shared and circular references, array holes, symbol keys, supported built-ins,
  and literal marker-shaped objects. Malformed containers, slot maps, scope
  maps, symbol references, and partial snapshots now fail closed.
- Isolate loader installations, snapshot state, event work, and resume
  deduplication per `Document`. Multiple initial or streamed snapshots,
  nested scopes, shadow-root removals, canceled imports, and destroyed SSR
  scopes now settle and clean up without leaking into sibling documents.
- Preserve user edits to inputs, selects, and contenteditable nodes across
  handler imports and resume failures; restore delegated event targets, canceled
  control defaults, owner context, manifest URLs relative to the document base,
  and cross-realm DOM/prefetch behavior.
- Isolate child, conditional, portal, Suspense, and ErrorBoundary
  materialization from parent effects while retaining the intended explicit
  getter, assigned-child, and branch dependencies.
- Make root/effect cleanup, scheduler flushing, guard queues, batches,
  transitions, fallback replacement, memo disposal, mount callbacks, and
  chained Suspense resolution deterministic under reentrancy and thrown or
  undefined-valued failures. DevTools hook failures are contained.
- Validate dynamic DOM names and preserve qualified namespace prefixes,
  reserved-prefix rules, template-content ownership, a shared Fragment identity,
  and the correct HTML/SVG/MathML context across deferred rendering.
  Development-only DOM lookup tables are removed from production bundles.

## 0.26.0

### Minor Changes

- Harden runtime lifecycle cleanup, hydration/resume validation, store platform
  objects, SSR session boundaries, and internal bundler behavior for the 0.26
  release train.
  - Dynamic inserts, nested `BindingHandle` children, portals, assigned event
    handlers, and DOM spread/list bindings now clean up with their owner roots
    more consistently.
  - Hydration/resume state now fails closed for invalid internal snapshots,
    serialized references, nested hydration scopes, root-guard rejections, and
    loader document boundaries.
  - Store proxies now keep URL, URLSearchParams, and other platform objects raw
    to avoid internal-slot receiver errors.
  - Tree-shaken internal bundles now preserve DOM creation registration for
    `spread` and `assign` helpers.

## 0.25.0

### Minor Changes

- Publish the runtime with the 0.25 release train.
  - No runtime API behavior changed in this release.

## 0.24.0

### Minor Changes

- Prevent dynamic child bindings from tracking signal reads that happen while a
  child node or component is being created.
  - Conditional children now avoid unnecessary remounts when setup-only signals
    read during child creation are updated later.

## 0.23.0

### Minor Changes

- Migrate runtime package builds from `tsup` to `tsdown` while preserving the
  public runtime, JSX runtime, JSX dev runtime, internal, loader, and development
  entrypoints across CJS and ESM outputs.
  - Clean builds continue to regenerate the full runtime artifact set before
    publication.

## 0.22.0

### Minor Changes

- df4ed26: Harden runtime scheduling, store, and recovery semantics after the
  release verification gate.
  - Pending flush queues now survive throwing effects and cleanup callbacks, and
    cached memo errors are rethrown instead of returning stale values.
  - Effects that write their own dependencies are scheduled for another pass
    instead of being skipped.
  - Stores now support Map/Set-like collections and internal-slot objects with
    coarse-grained notifications.
  - Duplicate keyed-list identities are pruned after each diff, and
    array-shaped `resetKeys` are compared element-by-element.

## 0.21.0

### Minor Changes

- Make tracked branch remounts transactional, preserve foreign control state, and harden cleanup registries, hydration diagnostics, and resumable event recovery.

## 0.20.0

### Minor Changes

- Add explicit reactive getter enforcement, snapshot migrations, loader diagnostics, hydration warnings, and devtools protocol helpers.

## 0.19.0

### Minor Changes

- Publish runtime with the library metadata and cache-fingerprint release train; no runtime API behavior changed in this release.

## 0.18.0

### Patch Changes

- Publish runtime with the strict diagnostics release train; no runtime API behavior changed.

## 0.17.1

### Patch Changes

- Harden cleanup ownership, delegated/spread event semantics, DOM spread children, ref assignment, provider rendering, and hydration spread handling.

## 0.17.0

### Minor Changes

- Add resumable event prop typings and stabilize relative QRL lookup, first-event hydration control state, and data URL imports.

## 0.16.0

### Minor Changes

- Publish runtime with the map-key validation and tooling analysis release; no runtime behavior changed in this release.

## 0.15.0

### Minor Changes

- Lazily allocate store signals, reset SSR tracking state when disabled, and clear delegated/tuple handlers on prop updates.

## 0.14.0

### Minor Changes

- Document multi-document rendering expectations and clean lint-only runtime paths.

## 0.13.0

### Minor Changes

- Publish runtime with the MCP launch release train; no runtime behavior changed in this release.

## 0.12.0

### Minor Changes

- Publish runtime with the strict-guarantee fixture release; no runtime behavior changed in this release.

## 0.11.0

### Minor Changes

- Use ownerDocument consistently for keyed lists, portals, markers, text bindings, and loader prefetch links.

## 0.10.0

### Minor Changes

- Guard resumable loader event failures, handle rejected async transitions, and keep effect timing instrumentation out of production hot paths.

## 0.9.0

### Minor Changes

- Reduce tracked-branch churn, avoid duplicate fallback renders, expand patch coverage, and harden structural patching.

## 0.8.0

### Minor Changes

- Publish runtime with the compiler HIR invariant release; no runtime behavior changed in this release.

## 0.7.0

### Minor Changes

- Harden signal dependency cleanup, transition pending state, non-reactive binding escapes, nested store reconciliation, and callback-prop getter fallback.

## 0.6.0

### Minor Changes

- Publish runtime with the compiler control-flow and HIR release; no runtime behavior changed in this release.

## 0.5.2

### Patch Changes

- Publish runtime with the SSR streaming release; no runtime API behavior changed in this patch.

## 0.5.1

### Patch Changes

- Fix effect cleanup semantics, list rest parameters, and ShadowRoot list handling.

## 0.5.0

### Minor Changes

- Publish runtime with SSR hydration and event handling coverage; no standalone runtime API changed in this release.

## 0.4.0

### Minor Changes

- Refresh runtime package metadata for release packaging.

## 0.3.0

### Minor Changes

- Improve reactive runtime behavior, simplify event delegation, and drop queues when cycle guards are exceeded.

## 0.2.3

### Patch Changes

- Publish runtime with the cross-module metadata release; no runtime behavior changed in this patch.

## 0.2.2

### Patch Changes

- Fix store cache behavior and dangerouslySetInnerHTML support.

## 0.2.1

### Patch Changes

- Fix `$state`/`$memo` macro integration and runtime type annotations.

## 0.2.0

### Minor Changes

- Fix suspended rendering behavior and add cycle protection coverage.

## 0.1.0

### Minor Changes

- Fix DOM binding and lifecycle behavior, and add explicit createRoot inheritance opt-in.

## 0.0.15

### Patch Changes

- Publish runtime with the props API release train.

## 0.0.14

### Patch Changes

- Unify the delegated event list, refactor public exports, and remove `useProp`.

## 0.0.13

### Patch Changes

- Use fine-grained keyed lists for unkeyed rendering and keep list items as raw primitives.

### Breaking Changes

- Remove list-container helper exports (`createKeyedListContainer`, `createKeyedBlock`, `moveMarkerBlock`, `destroyMarkerBlock`, `getFirstNodeAfter`) from the public runtime API; use `createKeyedList` instead.

## 0.0.12

### Patch Changes

- Fix ESM key handling, disposal, reorderBySwap, and runtime types.

## 0.0.11

### Patch Changes

- Fix effect cleanup behavior.

## 0.0.10

### Patch Changes

- Improve early runtime performance and integration stability.

## 0.0.9

### Patch Changes

- Fix host root, SVG, and list rendering behavior.

## 0.0.8

### Patch Changes

- Fix dependency tracking for store and reactivity updates.

## 0.0.7

### Patch Changes

- Fix runtime package configuration.

## 0.0.6

### Patch Changes

- Align runtime package version metadata.

## 0.0.5

### Patch Changes

- Fix compiler hoisted-function handling.

## 0.0.4

### Patch Changes

- Fix runtime event handler behavior.
- Fix compiler accessor handling.
