# @fictjs/router

## 0.40.1

### Patch Changes

- Keep the router compatible with Fict and the shared runtime across the 0.40 line. Route definitions and navigation APIs are unchanged.

- Updated dependencies
  - fict@0.40.1
  - @fictjs/runtime@0.40.1

## 0.40.0

### Breaking Changes

- Install `fict` and `@fictjs/runtime` from the 0.40 line. Both peer ranges now start at 0.40.0 and end before 0.41.0.

### Minor Changes

- Align the router with Fict 0.40 so that navigation and component cleanup share one runtime. Route definitions and navigation APIs are unchanged.

### Patch Changes

- Updated dependencies [8b65f3f, 55d0313, 7f13ec4, 88babae, 7651df9, 764db6b, f9fc24c, 1c5e86a, 05ac943, 8aa2ed9, 58873df, 70b0cb3, c3b2ffd, 514cf85, 7ecf606, 8118cc0]
  - @fictjs/runtime@0.40.0
  - fict@0.40.0

## 0.39.0

### Breaking Changes

- Install `fict` and `@fictjs/runtime` on the 0.39 line. `Link`, `NavLink` and `Form` use the corresponding JSX element handler types. When calling a forwarded handler, provide an event whose `currentTarget` is the correct element.

### Minor Changes

- 3f040f1: Infer `event.currentTarget` as `HTMLAnchorElement` for `Link` and `NavLink` click handlers and as `HTMLFormElement` for `Form` submit handlers. Handlers can now access the anchor URL or form fields without a cast.

### Patch Changes

- 7858e87: Select CommonJS declarations for `require` and ESM declarations for `import` across all typed entry points, including the automatic JSX runtimes. This fixes TypeScript errors in CommonJS projects using Node16 or Node18 module resolution.
- Updated dependencies [fae2343, a76f601, 5add539, 261d492, 7858e87, 6a2cffc, 9e32d51, 58798aa, 9a0ccab, 0148eab, 3c4d127, 598b731, 40a6144, 1bf9f44, 569ac42, ad12e79, 8994585, 48042d7, f5d019a, 77adac6, dcdfc7f, 2419e42, a2d5efa, 43fef24, a896cd9, f68cac9, ee22c52, 47a0ef8, 13a27e0, 3a3ab9d, 24d0d55, bfe3112, 246d70e, 8ed3f19, 3f040f1, 0f030af]
  - @fictjs/runtime@0.39.0
  - fict@0.39.0

## 0.38.0

### Minor Changes

- fix

### Patch Changes

- Updated dependencies
  - fict@0.38.0
  - @fictjs/runtime@0.38.0

## 0.37.0

### Breaking Changes

- Router now requires `@fictjs/runtime@^0.37.0` as a peer. If present, `fict` must also satisfy `^0.37.0`. Upgrade them together to keep route cleanup in the application runtime.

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

- 91410b4: Require a shared 0.37 runtime for SSR and the router. Both expose the
  application runtime as a peer and accept standalone runtime consumers. The webpack
  adapter uses the 0.37 compiler. The testing library retains its existing supported range
  and also accepts Core 1 candidates. The application and its companions select the same
  runtime when multiple compatible candidates are available.

### Patch Changes

- Give each committed route match tree its own preload and cleanup state when navigating between routes.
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
- Updated dependencies [f4ff365]
- Updated dependencies [287317f]
- Updated dependencies [176ba3e]
- Updated dependencies [f614dec]
- Updated dependencies [77af085]
- Updated dependencies [c42eace]
- Updated dependencies [d2c075d]
- Updated dependencies [5b7dbed]
- Updated dependencies [cc736e2]
- Updated dependencies [4c6d6cd]
- Updated dependencies [5b02bfc]
- Updated dependencies [13b0040]
- Updated dependencies [f0c27a6]
- Updated dependencies [bfa028a]
- Updated dependencies [9416d57]
- Updated dependencies [a526fe3]
- Updated dependencies [eb2ca67]
- Updated dependencies [b83ff6e]
- Updated dependencies [83935c0]
- Updated dependencies [a0f9bc7]
- Updated dependencies [0c73ac3]
- Updated dependencies [fbec673]
- Updated dependencies [7891069]
- Updated dependencies [64d12a3]
- Updated dependencies [9740341]
- Updated dependencies [9028a04]
- Updated dependencies [d3a9032]
- Updated dependencies [0cc4f2a]
- Updated dependencies [a64c53a]
- Updated dependencies [922a393]
- Updated dependencies [aa0f07f]
- Updated dependencies [2170841]
- Updated dependencies [b615c34]
- Updated dependencies [ec9a859]
- Updated dependencies [bae49ed]
- Updated dependencies [716b938]
- Updated dependencies [b3a2150]
- Updated dependencies [ba85ed8]
- Updated dependencies [f4e1c1e]
- Updated dependencies [af11127]
- Updated dependencies [11c905f]
  - @fictjs/runtime@0.37.0
  - fict@0.37.0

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

- Updated dependencies
  - @fictjs/runtime@0.34.0

## 0.33.0

### Minor Changes

- Adopt runtime 0.33's module-qualified resumable-scope lookup so routed SSR applications cannot
  resume a component through another module's colliding bundled export.

### Patch Changes

- Updated dependencies
  - @fictjs/runtime@0.33.0

## 0.29.0

### Minor Changes

- 8d78aa9: Expose query loading, error, status, and latest-value state. Reading a rejected
  query now throws its original rejection so route ErrorBoundaries can handle it,
  while successful `undefined` results remain distinguishable from failures.
- 8d78aa9: Make Link and NavLink prefetch matched route data and lazy components instead
  of emitting an unhandled custom event. Prefetching now respects router bases,
  navigation state, external and document-reload links, and retry behavior.
- 8d78aa9: Unify framework and router lazy components around preload, reset, retry, and
  Suspense semantics, including compatibility with legacy router lazy markers.
  Deprecate the router-specific resource helper in favor of `fict/plus` and add
  request cancellation to the retained compatibility implementation.

### Patch Changes

- 8982f34: Use compatible Core dependency ranges so Satellite packages are not released solely to follow a compatible Core version change.
- fix
- Updated dependencies
- Updated dependencies [8d78aa9]
- Updated dependencies [8d78aa9]
  - @fictjs/runtime@0.32.0

## 0.28.4

### Patch Changes

- @fictjs/runtime@0.31.0

## 0.28.3

### Patch Changes

- @fictjs/runtime@0.30.1

## 0.28.2

### Patch Changes

- @fictjs/runtime@0.30.0

## 0.28.1

### Patch Changes

- @fictjs/runtime@0.29.0

## 0.28.0

### Minor Changes

- Rank nested branches by their complete compiled pattern so a static route
  such as `/users/new` wins over an equally deep dynamic branch such as
  `/users/:id`.
- Make `Redirect from="..."` conditional on the current router-relative path,
  honor router bases, and prevent catch-all redirects from looping after they
  reach their target.
- Add `createResource(..., { suspense: true })`. Suspense mode throws a request
  token until the active load settles; non-Suspense mode returns `undefined`
  while loading. Refreshes clear current data while `latest()` retains the last
  successful value, including after a failed refresh.
- Follow both explicit `Location`/`X-Redirect` response headers and the final
  URL exposed after `fetch` follows a 302 or 303 form response. Same-origin
  destinations stay in the SPA router, while cross-origin destinations use a
  full-page navigation.
- Preserve the host's preceding `history.scrollRestoration` value. Disabled
  custom restoration no longer forces manual mode, and replacing or resetting
  an enabled manager restores the native setting it took over.

### Patch Changes

- Updated dependencies
- Updated dependencies [1d8200a]
- Updated dependencies [e870ecd]
- Updated dependencies [d5ad9eb]
  - @fictjs/runtime@0.28.0

## 0.27.0

### Minor Changes

- Publish the router with runtime 0.27 so routed trees receive the current
  ownership, resume, namespace, and deferred-rendering fixes.

### Patch Changes

- Match nested route branches deterministically, keep regular-expression
  filters reusable, reject malformed encoded params safely, enforce base-path
  segment boundaries, and replace stale match trees before rendering only the
  committed route result.
- Preserve programmatic navigation options, object targets, route-relative
  defaults, case-sensitive active links, hash and pop transitions, numeric
  history inputs, scroll state, and unindexed browser history rebasing.
  External links, downloads, reserved targets, and external hook targets remain
  under browser control.
- Resolve `Form` actions against the owning route, forward route params,
  encode action names, honor submitter overrides and index-route defaults, and
  serialize GET form entries with browser-compatible line breaks. Registered
  actions, route/path-relative basenames, external GET submissions, and
  `preventScrollReset` now retain their documented behavior.
- Track declarative, keyed, and GET fetcher submissions. Concurrent actions and
  retries settle independently, keyed replacements suppress stale completions,
  and fetcher leases and SSR submission stores are isolated per router
  instance.
- Isolate query caches per SSR request, include opaque arguments in cache
  identity, cache `undefined` results and failures, deduplicate refreshes,
  honor preload lifetimes, and avoid browser cleanup timers during SSR.
  Synchronous load/preload failures are contained, and route component props
  and preload state remain reactive.
- Dispose owned history listeners, route contexts, and before-leave handlers
  with their render roots. Navigation is blocked only by explicit prevention,
  and retry/proceed paths now settle safely.
- Remove the published bundle's undeclared optional `fict` runtime import.

- Updated dependencies:
  - @fictjs/runtime@0.27.0

## 0.26.0

### Minor Changes

- Publish router with runtime 0.26.0 so routed component trees receive the
  runtime cleanup, hydration/resume, store platform-object, and internal bundle
  fixes.
  - No router API behavior changed in this release.

### Patch Changes

- Updated dependencies
  - @fictjs/runtime@0.26.0

## 0.25.0

### Minor Changes

- Publish router with runtime 0.25.0.
  - No router API behavior changed in this release.

### Patch Changes

- Updated dependencies
  - @fictjs/runtime@0.25.0

## 0.24.0

### Minor Changes

- Publish router with runtime 0.24.0 so routed component trees pick up the
  child-binding untracking fix.
  - No router API behavior changed in this release.

### Patch Changes

- Updated dependencies
  - @fictjs/runtime@0.24.0

## 0.23.0

### Minor Changes

- Migrate router package builds from `tsup` to `tsdown` while preserving CJS/ESM
  outputs, declaration files, and JSX transform behavior.
  - Router output keeps the existing runtime dependency boundary and build-time
    handling for `import.meta` in CJS output.

### Patch Changes

- Updated dependencies
  - @fictjs/runtime@0.23.0

## 0.22.0

### Minor Changes

- Harden router components for strict compiler output and the 0.22 runtime train.
  - Route matches are updated through signals and accept materialized match
    objects.
  - Link/NavLink props avoid strict JSX diagnostics, bind computed props
    directly, and keep optional props typed precisely.
  - Route matching avoids `Array.prototype.at` so generated output stays
    compatible with the supported runtime targets.

### Patch Changes

- Updated dependencies [df4ed26]
  - @fictjs/runtime@0.22.0

## 0.21.0

### Minor Changes

- Keep router packaging aligned with the 0.21 runtime release train; no router API behavior changed in this release.

### Patch Changes

- Updated dependencies
  - @fictjs/runtime@0.21.0

## 0.20.0

### Minor Changes

- Keep router packaging aligned with the 0.20 runtime and SSR release train; no router API behavior changed in this release.

### Patch Changes

- Updated dependencies
  - @fictjs/runtime@0.20.0

## 0.19.0

### Minor Changes

- Keep router packaging aligned with the package metadata release train; no router API behavior changed in this release.

### Patch Changes

- Updated dependencies
  - @fictjs/runtime@0.19.0

## 0.18.0

### Patch Changes

- Updated dependencies
  - @fictjs/runtime@0.18.0

## 0.17.1

### Patch Changes

- Updated dependencies
  - @fictjs/runtime@0.17.1

## 0.17.0

### Minor Changes

- Align router with resumable event and hydration control-state runtime fixes.

### Patch Changes

- Updated dependencies
  - @fictjs/runtime@0.17.0

## 0.16.0

### Minor Changes

- Align router with map-key validation and analyzer tooling release updates.

### Patch Changes

- Updated dependencies
  - @fictjs/runtime@0.16.0

## 0.15.0

### Minor Changes

- Align router with runtime handler cleanup and dependency-walking fixes.

### Patch Changes

- Updated dependencies
  - @fictjs/runtime@0.15.0

## 0.14.0

### Minor Changes

- Align router with MCP security and runtime lint-cleanup release updates.

### Patch Changes

- Updated dependencies
  - @fictjs/runtime@0.14.0

## 0.13.0

### Minor Changes

- Align router with the MCP tooling release train.

### Patch Changes

- Updated dependencies
  - @fictjs/runtime@0.13.0

## 0.12.0

### Minor Changes

- Align router with strict-guarantee diagnostic fixes.

### Patch Changes

- Updated dependencies
  - @fictjs/runtime@0.12.0

## 0.11.0

### Minor Changes

- Align router with ownerDocument runtime fixes.

### Patch Changes

- Updated dependencies
  - @fictjs/runtime@0.11.0

## 0.10.0

### Minor Changes

- Align router with resumable-event, keyed-list, and state-write runtime/compiler fixes.

### Patch Changes

- Updated dependencies
  - @fictjs/runtime@0.10.0

## 0.9.0

### Minor Changes

- Align router with strict guarantee defaults and tracked branch patching fixes.

### Patch Changes

- Updated dependencies
  - @fictjs/runtime@0.9.0

## 0.8.0

### Minor Changes

- Align router with HIR fuzz and alias diagnostic compiler fixes.

### Patch Changes

- Updated dependencies
  - @fictjs/runtime@0.8.0

## 0.7.0

### Minor Changes

- Align router with runtime cleanup/performance and compiler metadata fixes.

### Patch Changes

- Updated dependencies
  - @fictjs/runtime@0.7.0

## 0.6.0

### Minor Changes

- Align router with control-flow and HIR compiler fixes.

### Patch Changes

- Updated dependencies
  - @fictjs/runtime@0.6.0

## 0.5.2

### Patch Changes

- Align router with SSR streaming and renderToPartial updates.
- Updated dependencies
  - @fictjs/runtime@0.5.2

## 0.5.1

### Patch Changes

- Fix router type surface.
- Updated dependencies
  - @fictjs/runtime@0.5.1

## 0.5.0

### Minor Changes

- Fix router behavior and add router test coverage and documentation.

### Patch Changes

- Updated dependencies
  - @fictjs/runtime@0.5.0

## 0.4.0

### Minor Changes

- Refresh router package metadata for release packaging.

### Patch Changes

- Updated dependencies
  - @fictjs/runtime@0.4.0

## 0.3.0

### Minor Changes

- Implement the core router and add route test coverage.

### Patch Changes

- Updated dependencies
  - fict@0.3.0
  - @fictjs/runtime@0.3.0

## 0.2.3

### Patch Changes

- Publish router with cross-module metadata release updates.

## 0.2.2

### Patch Changes

- Publish router with key narrowing and runtime store cache fixes.

## 0.2.1

### Patch Changes

- Publish router with HIR optimizer and macro fixes.

## 0.2.0

### Minor Changes

- Publish router with compiler/runtime integration and e2e coverage fixes.

## 0.1.0

### Minor Changes

- Publish router with initial runtime stability fixes.

## 0.0.15

### Patch Changes

- Initialize the router package.
