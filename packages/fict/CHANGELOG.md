# fict

## 0.40.1

### Patch Changes

- Update to `@fictjs/vite-plugin@0.40.1` to keep values derived from pre-bundled hooks reactive across development server restarts. The existing 0.40 runtime, router and SSR peer ranges remain compatible.

- Updated dependencies
  - @fictjs/router@0.40.1
  - @fictjs/ssr@0.40.1
  - @fictjs/runtime@0.40.1

## 0.40.0

### Breaking Changes

- Upgrade installed `@fictjs/router` and `@fictjs/ssr` packages to 0.40 alongside `fict`. Both optional peers now require at least 0.40.0.

### Minor Changes

- Use the 0.40 runtime for smaller HTML component mounts and reliable cleanup of keyed lists. The `$store` documentation now explains how maps, sets, dates and class instances behave. Assign a new instance to the containing property to notify subscribers.

### Patch Changes

- Updated dependencies [8b65f3f, 55d0313, 7f13ec4, 88babae, 7651df9, 764db6b, f9fc24c, 1c5e86a, 05ac943, 8aa2ed9, 58873df, 70b0cb3, c3b2ffd, 514cf85, 7ecf606, 8118cc0]
  - @fictjs/runtime@0.40.0
  - @fictjs/router@0.40.0
  - @fictjs/ssr@0.40.0

## 0.39.0

### Breaking Changes

- Recompile with the 0.39 compiler and runtime together. Compiled `$effect` callbacks first run after mount. Compute any values needed in the initial HTML during setup. `createEffect` still runs immediately.
- Use `resource.invalidate()` to invalidate all keys. Passing `undefined` explicitly now invalidates only the `undefined` key.
- Forward element events with their `JSX.TargetedEvent` types, handle `null` in ref callbacks, and replace `<portal>` with `createPortal`. An async producer must accept its own result as the next `context.previous`.
- Upgrade installed Router and SSR peers to 0.39 with the application. Serve HTML and client assets from the same build.

### Minor Changes

- 246d70e: Run `$effect` after the DOM. The first run now starts when the component's DOM is mounted and its refs are set, in one order with `onMount`. After a change, the effect runs again once the DOM shows that change. Before, the first run was part of setup. Refs were empty then, so an effect that starts with `if (!ref.current) return` subscribed to nothing and never ran again.

  What changes for existing code:
  - State that the first run writes is not part of the first DOM or of synchronously rendered server HTML. It appears right after the mount. Compute such values during setup.
  - An effect reads the last value that setup gave to a plain local, not the value at the place of the effect.
  - Effects of suspended content start when the content is shown.
  - `createEffect`, and setup statements that read state such as `console.log(count)`, still run at once.

  The compiler calls two new runtime helpers, `__fictUsePostEffect` and `createPostEffect`, so update `fict`, `@fictjs/runtime` and the compiler together. Packages that an older compiler built keep running with their old timing.

  `FICT-R005` now also reports an error when an `$effect` reads state only after it found the element of a `ref`, and state decides whether that element is rendered. Read the condition first: `if (!open || !panel.current) return`. For `createEffect`, which runs before the elements exist, it reports every such ref of the component.

- 3f040f1: Correct the public types that rejected documented code under `tsc --strict`.
  - Event handlers receive `JSX.TargetedEvent`: `currentTarget` has the type of the element with the handler, so `onInput={e => (name = e.currentTarget.value)}` type checks. `target` has it as well for `<input>`, `<textarea>`, the value events of a `<select>` and events that do not bubble. Elsewhere it is an `Element`.
  - `$async(context => …)` and `createAsyncMemo(context => …)` infer the result of a producer that uses its context.
  - `JSX.IntrinsicElements` covers the elements, events and attributes of the DOM library, among them `innerHTML`, `dangerouslySetInnerHTML`, `onDoubleClick`, capture and passive handlers, form overrides of submit buttons, SVG and MathML. Optional attributes accept `undefined` with `exactOptionalPropertyTypes`, and `class` and `style` accept `false`.
  - `Component` and `lazy()` accept props that are declared as an `interface`. `<Fragment key={id}>` type checks. The `reset` argument of an `ErrorBoundary` fallback is always present, and the `fallback` of `Suspense` is optional.
  - The start function of `useTransition` accepts callbacks with any result.

  `onDoubleClick` now listens to `dblclick`. It listened to an event that no browser dispatches. SVG elements accept every presentation attribute in its React spelling, such as `letterSpacing` and `pointerEvents`.

  Some code needs a change:
  - A component that calls a handler from element props with a plain DOM event, as in `props.onKeyDown?.(event)` with `event: KeyboardEvent`, declares the event as `JSX.TargetedEvent<HTMLInputElement, KeyboardEvent>`.
  - `RefCallback` receives `null` when the element is removed, as it always did at run time.
  - `<portal>` is no longer an element. It never had a meaning; use `createPortal`.

### Patch Changes

- a76f601: Require the results of `$async` and `createAsyncMemo` to be valid inputs to the next run. TypeScript now rejects a producer that expects a string in `context.previous` but returns a number.
- 5add539: Keep the value an effect read when it writes to its own dependency and another reader commits the change. Cleanup sees a later value only if the effect tracked it again.
- 261d492: Allow an effect cleanup to read a lazy memo for the first time during unmount, even when the memo was declared after the effect and no `onDestroy` callback was registered.
- 7858e87: Select CommonJS declarations for `require` and ESM declarations for `import` across all typed entry points, including the automatic JSX runtimes. This fixes TypeScript errors in CommonJS projects using Node16 or Node18 module resolution.
- 6a2cffc: Isolate eager hydration claims (`hydration-claims.ts`, `hydrate.ts`), SSR marker/form-property reflection (`resumable-host.ts`), and async transition lease tracking (`transition-scope.ts`) behind install-on-use hooks so CSR-only bundles drop unused hydration, SSR, and transition machinery across both Rollup and Rolldown, and deduplicate shared DOM prop/boundary/list/resource runtime paths.
- 9e32d51: Export the documented `StyleValue`, `CSSStyleObject` and `ClassObject` types from `fict` and `@fictjs/runtime` so applications can type reusable style and class objects.
- 3c4d127: Keep the previous subscription values for effects waiting behind urgent updates or a thrown error. Their cleanups now see the values they opened, including when disposal happens before the queue resumes.
- 598b731: Type `onCommand` on JSX elements so handlers can read the command, its source and the target element when using a button with `commandFor`. The declarations also work with TypeScript 5.9.
- ad12e79: Keep destructured rest props in sync when a JSX spread adds or drops keys or changes which source supplies a prop. Forwarding the rest continues to omit the destructured keys, including in server snapshots.
- 8994585: Update DOM bindings between client mount effects. If the first effect shows a conditional element, the next effect can use its ref immediately. Synchronous server HTML still reflects setup values.
- Read a resource's key getter on each cache operation so changing the key selects the correct cached value. Restore reactive reset keys in ErrorBoundary and Suspense.
- 43fef24: Keep a resource usable when an abort listener or mutation updater invalidates its key or starts a replacement. The earlier read or mutation now leaves the replacement intact.
- a896cd9: Refetch a resource when nested request arguments change in place under a fixed or computed cache key. A pending response for the old arguments can no longer replace the new result.
- f68cac9: Keep prefetched data and optimistic updates on the first resource read when the reset value is unchanged. Changing the reset value still triggers a fresh request.
- ee22c52: Release unowned resource values and keys in `cache.mode: 'none'`, including when an updater or reset getter throws. Optimistic writes still update active readers.
- 47a0ef8: Keep the original request arguments when another prefetch joins the same pending cache key. A later read now reuses the matching request or fetches the correct data for different inputs.
- 13a27e0: Apply the same cache policy to resource prefetches and reads. Prefetch now refreshes settled entries after arguments or reset tokens change, respects cached failures, and keeps stale data visible during background revalidation.
- 3a3ab9d: Export the documented `Resource` type from `fict/plus` and infer the request argument in `key` callbacks under strict TypeScript. Static cache keys keep their existing behavior.
- 24d0d55: Allow an independent resource read to retry immediately after an uncached failure or a response with zero TTL. A reactive view updating in response to the result can still read it without starting another request.
- bfe3112: Limit `resource.invalidate(undefined)` to the explicit `undefined` key, just like prefetch and mutation key overrides. Call `resource.invalidate()` with no arguments to clear every key.
- Updated dependencies [fae2343, a76f601, 5add539, 261d492, 7858e87, 6a2cffc, 9e32d51, 58798aa, 9a0ccab, 0148eab, 3c4d127, 598b731, 40a6144, 1bf9f44, 569ac42, ad12e79, 8994585, 48042d7, f5d019a, 77adac6, dcdfc7f, 2419e42, a2d5efa, 246d70e, 8ed3f19, edd20cd, 5a2d781, 46f28f2, 514efe4, 3f040f1, 0f030af]
  - @fictjs/router@0.39.0
  - @fictjs/ssr@0.39.0
  - @fictjs/runtime@0.39.0

## 0.38.0

### Minor Changes

- fix

### Patch Changes

- Updated dependencies
  - @fictjs/router@0.38.0
  - @fictjs/runtime@0.38.0
  - @fictjs/ssr@0.38.0

## 0.37.0

### Breaking Changes

- If you use SSR or Router, upgrade those packages with `fict`. The 0.37 host requires `@fictjs/runtime@^0.37.0` and excludes the 0.36 versions of both optional companions.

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

- 5972192: Preserve server DOM and pre-hydration input when a component prepares JSX children or mapped rows before rendering their parent.
- f4ff365: Keep `$store` getters lazy when assigning to a previously observed setter. A transformed value or a getter error is now observed on the next reactive read.
- 5b02bfc: Keep `$store` readers in sync with inherited values after deleting an own property or truncating an array, without eagerly running inherited getters.
- 13b0040: Keep $store array length, deleted indices, membership and key enumeration in sync when non-configurable entries prevent a full truncation. Handle sparse arrays without scanning every position.
- bfa028a: Evaluate a resource argument accessor once per tracked update. The cache key and fetcher now receive the same object, including when an accessor creates a fresh object.
- 9416d57: Reduce the resource import size by sharing cache invalidation, removing unused request metadata and simplifying primitive key encoding. Keep distinct keys for negative zero, infinities and numeric types.
- a526fe3: Keep resource reads synchronized with inline and named data arguments, including resource handles imported through module re-exports. Explicit reactive getters and ordinary function-valued arguments keep their original calling conventions.

  Capture ordinary variables and getters once, including fields mixed with live props in the same request. Refresh uses the captured values.

- eb2ca67: Warn in development when `resource` `read()` or `mutate()` receives a function that is not marked with `reactive()`. Such a function is passed to the fetcher as the argument value rather than called, so a getter written as `read(() => ({ id }))` silently fetched with the function itself. The `read` documentation now says which getters are called.
- b615c34: Bind inherited store methods to the receiving store so accessing parent and child methods in either order cannot redirect mutations to the other record.
- ec9a859: Refresh store consumers when freezing or locking a property changes a proxied object or bound method back to its original value. Preserve method identity while the property is only sealed.
- bae49ed: Notify store readers when a setter redefines its own property before throwing. Preserve the exception and avoid invoking the getter during assignment.
- 716b938: Give records inheriting from a store their own reactive identity. Keep shadowed keys independent and resume tracking inherited values and presence when an override is removed.
- b3a2150: Refresh store readers when a getter is replaced or deleted, even if its replacement matches the first result and the getter has since changed through another dependency.
- ba85ed8: Use Object.is for store property values and descriptors. Readers now observe transitions between positive and negative zero and skip repeated NaN writes, including row updates and reconciled stores.
- f4e1c1e: Keep inherited descriptor checks during writes and deletions from subscribing the writing effect to the prototype store.
- Updated dependencies [b24b8aa]
- Updated dependencies [ffcd963]
- Updated dependencies [2453a81]
- Updated dependencies [52ea1a3]
- Updated dependencies [42ffa65]
- Updated dependencies [824b9c1]
- Updated dependencies [138e6b6]
- Updated dependencies [4df969b]
- Updated dependencies [a441683]
- Updated dependencies [99114a8]
- Updated dependencies [57830ff]
- Updated dependencies [64dea92]
- Updated dependencies [5972192]
- Updated dependencies [a23f349]
- Updated dependencies [42457d9]
- Updated dependencies [84d8f13]
- Updated dependencies [287317f]
- Updated dependencies [176ba3e]
- Updated dependencies [f614dec]
- Updated dependencies [77af085]
- Updated dependencies [c42eace]
- Updated dependencies [d2c075d]
- Updated dependencies [5b7dbed]
- Updated dependencies [84a3c75]
- Updated dependencies [cc736e2]
- Updated dependencies [4c6d6cd]
- Updated dependencies [f0c27a6]
- Updated dependencies [b83ff6e]
- Updated dependencies [83935c0]
- Updated dependencies [a0f9bc7]
- Updated dependencies [0c73ac3]
- Updated dependencies [fbec673]
- Updated dependencies [7891069]
- Updated dependencies [64d12a3]
- Updated dependencies [91410b4]
- Updated dependencies [9740341]
- Updated dependencies [9028a04]
- Updated dependencies [d3a9032]
- Updated dependencies [0cc4f2a]
- Updated dependencies [a64c53a]
- Updated dependencies [922a393]
- Updated dependencies [aa0f07f]
- Updated dependencies [2170841]
- Updated dependencies [31d138e]
- Updated dependencies [ec9a859]
- Updated dependencies [bae49ed]
- Updated dependencies [716b938]
- Updated dependencies [b3a2150]
- Updated dependencies [ba85ed8]
- Updated dependencies [f4e1c1e]
- Updated dependencies [af11127]
- Updated dependencies [11c905f]
  - @fictjs/runtime@0.37.0
  - @fictjs/ssr@0.37.0
  - @fictjs/router@0.37.0

## 0.36.0

### Minor Changes

- fix

### Patch Changes

- Updated dependencies
  - @fictjs/runtime@0.36.0

## 0.35.0

### Minor Changes

- fix

### Patch Changes

- Updated dependencies
  - @fictjs/runtime@0.35.0

## 0.34.0

### Patch Changes

- Adopt runtime 0.34's hydration fixes so compiled inserts and generic VNode trees preserve
  nested resumable component hosts and their server-rendered DOM.
- Updated dependencies
  - @fictjs/runtime@0.34.0

## 0.33.0

### Minor Changes

- Expose runtime 0.33's module-qualified resumable-scope lookup through
  `fict/experimental/loader`, preventing cross-module resume collisions when bundlers coalesce
  generated resume names.

### Patch Changes

- Updated dependencies
  - @fictjs/runtime@0.33.0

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

- Keep the runtime's high-threshold cycle hard guard active in production, including bounded
  telemetry and runaway-queue recovery.
- Publish the top-level entrypoints with the runtime fixes for raw-text JSX coercion and isolated
  component spread inputs.
- Updated dependency:
  - `@fictjs/runtime@0.32.0`

## 0.31.0

### Breaking Changes

- Remove the legacy TypeScript/Babel compiler stack and make the Rust native compiler mandatory.
  - `@fictjs/compiler` now exposes only the Rust request API; `./legacy` and `createFictPlugin` are removed.
  - `@fictjs/vite-plugin` no longer accepts legacy or shadow backend selection and always uses the native compiler.
  - `@fictjs/webpack-plugin` no longer provides the Babel preset/legacy loader path and requires the native compiler.
  - `@fictjs/babel-preset` is retired; `0.30.1` remains the final legacy-compatible release and rollback target.

  Follow `docs/migration-guide.md` before upgrading. Native compiler installation failures now fail closed instead of falling back to Babel.

### Patch Changes

- @fictjs/runtime@0.31.0

## 0.30.1

### Patch Changes

- @fictjs/runtime@0.30.1

## 0.30.0

### Patch Changes

- @fictjs/runtime@0.30.0

## 0.29.0

### Patch Changes

- @fictjs/runtime@0.29.0

## 0.28.0

### Breaking Changes

- **Preview resumability:** replace imports from `fict/loader` with
  `fict/experimental/loader`. The former subpath is no longer exported, and the
  new entrypoint remains experimental with no Core 1.0 semver guarantee.
- `$store` now deep-proxies only arrays and plain records. Class instances and
  branded platform objects such as `Date`, `Map`, and `URL` remain opaque so
  private fields and internal slots keep their native receiver. Keep reactive
  mutable fields in plain objects or arrays when deep tracking is required.

### Minor Changes

- Make `$store` reflection reactive without invoking getters. The `in`
  operator now distinguishes a missing key from an own key whose value is
  `undefined`, and descriptor subscribers update correctly after definitions,
  deletions, and array truncation.
- Clear `resource(...).read(...).data` reactively when the current fetch or
  refresh fails instead of exposing the previous successful value as current
  data after an error.
- Fix the re-exported `createSelector` for custom equality functions and shared
  observers so every equivalent key updates and disposing one root does not
  detach subscribers owned by another root.

### Patch Changes

- Updated dependencies
- Updated dependencies [1d8200a]
- Updated dependencies [e870ecd]
- Updated dependencies [d5ad9eb]
  - @fictjs/runtime@0.28.0

## 0.27.0

### Breaking Changes

- **Preview — resumable SSR snapshots:** the matching SSR writer now emits
  snapshot schema v2. `fict/loader` rejects missing-version and v1 snapshots
  by default because historical v1 writers used two byte-compatible but
  semantically different props encodings.
  - Deploy the SSR writer, cached HTML/PPR output, client loader, manifest, QRL
    chunks, and external stream runtime as one build, and purge documents
    generated by older writers.
  - For intentionally retained legacy output, explicitly select
    `createLegacySnapshotMigration('raw-props')` for unversioned/v1 writers
    through v0.21 or `createLegacySnapshotMigration('encoded-props')` for v1
    writers from v0.22 through v0.26. Select from deployment history, never
    payload shape.
  - Use `onSnapshotRejected` to mount an application-owned CSR fallback after
    the loader disengages; `onSnapshotIssue` is telemetry-only.

### Minor Changes

- Isolate resource caches per SSR request and make custom cache keys include
  their prefetch arguments, preventing cross-request and same-key collisions.
- Expire zero-TTL resources immediately, enforce cache bounds after fetches,
  and normalize synchronous or asynchronous fetch failures.
- Normalize lazy-loader failures, cache falsy rejection reasons, and restart
  suspended loads when a lazy boundary is reset.
- Publish the public package with runtime 0.27 so applications receive the
  loader, lifecycle, ownership, namespace, and deferred-rendering fixes
  described in the runtime changelog.

### Patch Changes

- Updated dependencies:
  - @fictjs/runtime@0.27.0

## 0.26.0

### Minor Changes

- Publish the public `fict` package with runtime 0.26.0 so applications receive
  the runtime lifecycle, hydration/resume, store platform-object, SSR session,
  and internal bundle fixes.
  - No additional public `fict` package API behavior changed in this release.

### Patch Changes

- Updated dependencies
  - @fictjs/runtime@0.26.0

## 0.25.0

### Minor Changes

- Publish the public `fict` package with runtime 0.25.0.
  - No additional `fict` package API behavior changed in this release.

### Patch Changes

- Updated dependencies
  - @fictjs/runtime@0.25.0

## 0.24.0

### Minor Changes

- Publish the public `fict` package with runtime 0.24.0 so consumers receive the
  child-binding untracking fix.
  - No additional `fict` package API behavior changed in this release.

### Patch Changes

- Updated dependencies
  - @fictjs/runtime@0.24.0

## 0.23.0

### Minor Changes

- Migrate the public `fict` package build from `tsup` to `tsdown` while
  preserving the main, internal, loader, JSX runtime, advanced, and development
  export surfaces.
  - Source maps and declaration outputs remain published with the package.

### Patch Changes

- Updated dependencies
  - @fictjs/runtime@0.23.0

## 0.22.0

### Minor Changes

- df4ed26: Harden the public Fict package for the 0.22 release train.
  - `resource` now uses structural cache keys, bounds its default cache with
    `maxEntries: 256`, and reuses in-flight fetches for equivalent keys.
  - The bundled runtime bridge picks up the 0.22 scheduler, store, keyed-list,
    and reset-key recovery fixes.

### Patch Changes

- Updated dependencies [df4ed26]
  - @fictjs/runtime@0.22.0

## 0.21.0

### Minor Changes

- Improve uncompiled macro diagnostics and trim bundled dev-only diagnostic code while keeping the Fict runtime bridge aligned with runtime 0.21.

### Patch Changes

- Updated dependencies
  - @fictjs/runtime@0.21.0

## 0.20.0

### Minor Changes

- Surface the devtools protocol through the advanced entry point and keep reactive marker exports limited to advanced builds.

### Patch Changes

- Updated dependencies
  - @fictjs/runtime@0.20.0

## 0.19.0

### Minor Changes

- Resolve published Fict package metadata for library consumers and keep package configuration compatible with the Vite/Vitest updates.

### Patch Changes

- Updated dependencies
  - @fictjs/runtime@0.19.0

## 0.18.0

### Patch Changes

- Updated dependencies
  - @fictjs/runtime@0.18.0

## 0.17.1

### Patch Changes

- Fix standard `fict` app installs so compiler-generated helpers resolve through `fict/internal` and `fict/loader` instead of requiring a separate top-level `@fictjs/runtime` install. This also adds the new `fict/internal`, `fict/internal/list`, and `fict/loader` bridge entrypoints and updates docs/examples to use the main `fict` package consistently.
- Updated dependencies
  - @fictjs/runtime@0.17.1

## 0.17.0

### Minor Changes

- Align the root package with resumable event and hydration runtime/compiler fixes.

### Patch Changes

- Updated dependencies
  - @fictjs/runtime@0.17.0

## 0.16.0

### Minor Changes

- Update package release metadata and docs alongside map-key validation and analyzer tooling.

### Patch Changes

- Updated dependencies
  - @fictjs/runtime@0.16.0

## 0.15.0

### Minor Changes

- Align the root package with dependency walking, handler cleanup, and spread semantics fixes.

### Patch Changes

- Updated dependencies
  - @fictjs/runtime@0.15.0

## 0.14.0

### Minor Changes

- Align the root package with MCP security, diagnostics, and lint-cleanup fixes.

### Patch Changes

- Updated dependencies
  - @fictjs/runtime@0.14.0

## 0.13.0

### Minor Changes

- Publish the root package with the MCP tooling release train.

### Patch Changes

- Updated dependencies
  - @fictjs/runtime@0.13.0

## 0.12.0

### Minor Changes

- Stabilize e2e fixtures under strict-guarantee defaults.

### Patch Changes

- Updated dependencies
  - @fictjs/runtime@0.12.0

## 0.11.0

### Minor Changes

- Fix package types while adopting ownerDocument runtime and compiler callback fixes.

### Patch Changes

- Updated dependencies
  - @fictjs/runtime@0.11.0

## 0.10.0

### Minor Changes

- Publish the root package with resumable-event, keyed-list, state-write, playground, and devtools updates.

### Patch Changes

- Updated dependencies
  - @fictjs/runtime@0.10.0

## 0.9.0

### Minor Changes

- Avoid runtime pretest rebuild races under strict guarantee defaults.

### Patch Changes

- Updated dependencies
  - @fictjs/runtime@0.9.0

## 0.8.0

### Minor Changes

- Publish the root package with HIR fuzz and alias diagnostic fixes.

### Patch Changes

- Updated dependencies
  - @fictjs/runtime@0.8.0

## 0.7.0

### Minor Changes

- Improve package performance while adopting compiler metadata and runtime cleanup fixes.

### Patch Changes

- Updated dependencies
  - @fictjs/runtime@0.7.0

## 0.6.0

### Minor Changes

- Publish the root package with control-flow, HIR, and Babel compatibility compiler fixes.

### Patch Changes

- Updated dependencies
  - @fictjs/runtime@0.6.0

## 0.5.2

### Patch Changes

- Publish the root package with SSR streaming and renderToPartial support.
- Updated dependencies
  - @fictjs/runtime@0.5.2

## 0.5.1

### Patch Changes

- Fix effect cleanup semantics, list rest parameters, and ShadowRoot list support.
- Updated dependencies
  - @fictjs/runtime@0.5.1

## 0.5.0

### Minor Changes

- Fix SSR integration for the root package as core SSR and hydration support land.

### Patch Changes

- Updated dependencies
  - @fictjs/runtime@0.5.0

## 0.4.0

### Minor Changes

- Refresh root package metadata for release packaging.

### Patch Changes

- Updated dependencies
  - @fictjs/runtime@0.4.0

## 0.3.0

### Minor Changes

- Improve compiler/runtime reactive behavior, event delegation cycle guards, renderHook macros, and Vite package metadata resolution.

### Patch Changes

- Updated dependencies
  - @fictjs/runtime@0.3.0

## 0.2.3

### Patch Changes

- Publish the root package with cross-module reactive metadata and dynamic key narrowing fixes.
- Updated dependencies
  - @fictjs/runtime@0.2.3

## 0.2.2

### Patch Changes

- Enhance resources and dangerouslySetInnerHTML handling while adopting compiler and Vite transform cache fixes.
- Updated dependencies
  - @fictjs/runtime@0.2.2

## 0.2.1

### Patch Changes

- Fix `$state` and `$memo` macro behavior while adopting the HIR optimizer release.
- Updated dependencies
  - @fictjs/runtime@0.2.1

## 0.2.0

### Minor Changes

- Fix compiler integration, add more testing, and update documentation.

### Patch Changes

- Updated dependencies
  - @fictjs/runtime@0.2.0

## 0.1.0

### Minor Changes

- Fix lifecycle behavior and adopt DOM binding/createRoot runtime stability fixes.

### Patch Changes

- Updated dependencies
  - @fictjs/runtime@0.1.0

## 0.0.15

### Patch Changes

- Publish the root package with props API fixes and router package scaffolding.
- Updated dependencies
  - @fictjs/runtime@0.0.15

## 0.0.14

### Patch Changes

- Refactor the prop API and package exports.
- Updated dependencies
  - @fictjs/runtime@0.0.14

## 0.0.13

### Patch Changes

- Publish the root package with dev-mode and bundle-size fixes from the runtime/list release.
- Updated dependencies
  - @fictjs/runtime@0.0.13

## 0.0.12

### Patch Changes

- Publish the root package with runtime ESM key, disposal, reorder, and package metadata fixes.
- Updated dependencies
  - @fictjs/runtime@0.0.12

## 0.0.11

### Patch Changes

- Publish the root package with event handler invocation and effect cleanup fixes.
- Updated dependencies
  - @fictjs/runtime@0.0.11

## 0.0.10

### Patch Changes

- Improve early integration stability and performance.
- Updated dependencies
  - @fictjs/runtime@0.0.10

## 0.0.9

### Patch Changes

- Fix sourcemap, host root, SVG, and list behavior.
- Updated dependencies
  - @fictjs/runtime@0.0.9

## 0.0.8

### Patch Changes

- Fix dependency metadata around reactivity, `$state`, hooks, and store updates.
- Updated dependencies
  - @fictjs/runtime@0.0.8
  - @fictjs/vite-plugin@0.0.8

## 0.0.7

### Patch Changes

- Fix package configuration for the root package and dependencies.
- Updated dependencies
  - @fictjs/vite-plugin@0.0.7
  - @fictjs/runtime@0.0.7

## 0.0.6

### Patch Changes

- Align root package version metadata.
- Updated dependencies
  - @fictjs/runtime@0.0.6
  - @fictjs/vite-plugin@0.0.6

## 0.0.5

### Patch Changes

- Fix compiler hoisted-function handling.
- Updated dependencies
  - @fictjs/runtime@0.0.5
  - @fictjs/vite-plugin@0.0.5

## 0.0.4

### Patch Changes

- Fix runtime event handler behavior.
- Fix compiler accessor handling.
- Updated dependencies
  - @fictjs/runtime@0.0.4
  - @fictjs/vite-plugin@0.0.4
