# @fictjs/runtime

## 0.38.0

### Minor Changes

- fix

## 0.37.0

### Breaking Changes

- Install the 0.37 versions of `fict`, SSR and Router with this runtime when using those packages. SSR and Router now rely on the application to supply a compatible shared runtime.

### Minor Changes

- 824b9c1: Upgrade the compiler, runtime and build integrations together to 0.37.0.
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
  Live VNodes respect later spread overrides and restore the latest underlying value
  when an override is disposed. Customized built-in elements retain their setters.
  Reactive option values fall back to the option label when removed. Controlled
  selects synchronize once per option update, and falsy handlers release listeners.
  Direct JSX factory calls check required and unknown component props.
  Independent spreads preserve shared refs until their last owner releases them,
  keep consumed once handlers inactive when an override is removed, and preserve
  detached link destinations and label associations. Imperatively created customized built-ins receive
  reflected values through their setters. Repeated boolean attribute writes repair
  external DOM changes.

### Patch Changes

- b24b8aa: Render reactive text children in HTML text-only elements without inserting comment anchors, including during SSR and hydration.
- ffcd963: Cancel a pending ref when the previous ref unmounts its owner. Release callback and object refs exactly once when attaching them triggers unmount.
- 2453a81: Read a returned thenable’s `then` method once in `useTransition` so a one-shot getter cannot cause pending state to clear before the asynchronous work finishes.
- 52ea1a3: Claim server-rendered children owned by textarea values, textContent or HTML properties during strict VNode hydration.
- 42ffa65: Clear missing form values on reused elements and during hydration so empty fields never submit the text “undefined” or select a matching option by mistake.
- 138e6b6: Apply `prop:style` through the same style binding as `style`, including CSS custom properties, numeric units and removal of deleted keys from reused objects.
- 4df969b: Keep keyed rows for nested lists whose row values are plain arrays, so immutable outer row updates preserve the inner DOM and its input state. A row value with its own `map` still renders through that method.
- a441683: Release pending portal content when rendering, clearing previous content or inserting a custom element synchronously stops the portal or its owner. Abandoned content no longer runs refs or mount callbacks.
- 99114a8: Preserve live children and textarea form values when a retained element switches between children, ordinary properties and explicit `prop:` content properties.
- 57830ff: Accept the first successful memo result after suspension without calling the equality comparator with a missing previous value.
- 64dea92: Keep a textarea’s submitted value in sync across repeated transitions from `value` to defaults and children. Preserve controlled empty strings and stop following defaults once the user edits the field.
- 5972192: Preserve server DOM and pre-hydration input when a component prepares JSX children or mapped rows before rendering their parent.
- a23f349: Hydrating an empty insert that follows static text, such as `<p>Hello {name}</p>` with a nullish, boolean or empty `name`, no longer reports an extra server-rendered node or throws under `strictHydration`.
- 42457d9: Initialize select defaults as option default selections so uncontrolled choices and form resets work after the options mount.
- 84d8f13: Update internal store readers when deletion or truncation reveals an inherited value. Run inherited getters only when the property is read.
- 287317f: Use HTML option text as the implicit value when server rendering selects, including whitespace normalization.
- 176ba3e: Run `onMount` callbacks inside `createAsyncEffect` after a successful commit mounts. Preserve the current work while data is pending and cancel unmounted callbacks on disposal.
- f614dec: Preserve HTML attribute removal and boolean semantics across development and production renders, retained VNodes and spreads. Bind form and list associations without assigning to read-only DOM properties.
- 77af085: Reflect JSX `httpEquiv` and `acceptCharset` using their standard HTML attribute names.
- c42eace: Keep existing DOM nodes in their original container when a portal replacement is cancelled or a previous cleanup throws before insertion.
- d2c075d: Cancel pending portal refs and mount callbacks when the parent scope stops during the initial attachment.
- 5b7dbed: Preserve server DOM and pre-hydration form input when JSX is queued in local arrays or prepared by a render helper from another module. Keep factory evaluation synchronous and preserve imperative DOM reads.
- cc736e2: Keep ordered keyed rows attached during reorders so moving a few rows preserves custom element state in the others.
- 4c6d6cd: Notify subscribers when an async memo is disposed even if its cleanup throws. Keep the original cleanup error visible to the caller.
- f0c27a6: Keep textarea display and form submission in sync when switching from a controlled value to child text or a new default. Preserve later user edits when the default changes.
- b83ff6e: Restore child content and its reactive updates when a reused element switches back from textContent, innerHTML or dangerouslySetInnerHTML. Dispose the previous child bindings when ownership changes.
- 83935c0: Keep internal store readers subscribed after a getter throws so replacing the property can recover without a manual read.
- a0f9bc7: Share DOM child materialization and cleanup across bindings and make unused cycle guard functions removable by bundlers. Both module formats stay within their existing production size limits.
- 0c73ac3: Render ErrorBoundary fallback factories in their own component context. Named JSX helpers can display asynchronous errors and retain their bindings until reset or unmount.
- fbec673: Preserve keyed row identity when a collection expression requires the ordinary JavaScript mapping operation. Editing another row retains component state, uncontrolled input values and focus.

  Retained keyed rows keep keyboard focus and the input selection when the active row moves.

- 7891069: Render keyed HTML void elements without inserting hydration markers inside them. Server-rendered lists can now contain uncontrolled inputs.

  The SSR package bundles its void-element check to support the full declared runtime peer range.

- 64d12a3: Resolve reactive array entries before keyed VNode reconciliation in `insert()`. Lists whose elements are wrapped in `__fictReactive` for reactive keys—such as child prop arrays, reassigned `$store` arrays and imported signal lists—now preserve DOM identity, component state and uncontrolled input drafts across updates and strict SSR hydration.
- 9740341: Apply array values to every matching option of a controlled multiple select, including after option insertion or value replacement.
- 9028a04: Place input and textarea defaults in the server HTML so they are visible before hydration.
- d3a9032: Notify every subscriber when a memo throws during an early read in a batch. Other views now show the same fallback and recover even if the next value matches the previous one.
- 0cc4f2a: Reduce the work needed to update text and child properties. Text bindings now read the live DOM once when repairing external edits.
- a64c53a: Avoid invoking an async producer after abort listeners, iterator teardown or cleanup synchronously dispose it during a refresh.
- 922a393: Remove deleted styles and CSS custom properties when a reused element receives the same mutable style object. Read style getters once per update.
- aa0f07f: Release spread children before switching to a content property, including equal text and repeated changes in the same batch. Keep a single binding while ownership changes.
- 2170841: Update the submitted textarea value when spread children change after control is released, without overwriting subsequent edits.
- ec9a859: Refresh store consumers when freezing or locking a property changes a proxied object or bound method back to its original value. Preserve method identity while the property is only sealed.
- bae49ed: Notify store readers when a setter redefines its own property before throwing. Preserve the exception and avoid invoking the getter during assignment.
- 716b938: Give records inheriting from a store their own reactive identity. Keep shadowed keys independent and resume tracking inherited values and presence when an override is removed.
- b3a2150: Refresh store readers when a getter is replaced or deleted, even if its replacement matches the first result and the getter has since changed through another dependency.
- ba85ed8: Use Object.is for store property values and descriptors. Readers now observe transitions between positive and negative zero and skip repeated NaN writes, including row updates and reconciled stores.
- f4e1c1e: Keep inherited descriptor checks during writes and deletions from subscribing the writing effect to the prototype store.
- af11127: Keep internal store descriptor reads up to date when an array refuses to shrink but its length becomes read-only.
- 11c905f: Retry a memo after its inputs change when a reactive consumer caught an error on the first read. Unobserved callers can still retry directly.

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
