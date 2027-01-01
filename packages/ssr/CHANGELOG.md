# @fictjs/ssr

## 0.40.1

### Patch Changes

- Keep SSR compatible with Fict and the shared runtime across the 0.40 line. Rendering and hydration APIs are unchanged.

- Updated dependencies
  - fict@0.40.1
  - @fictjs/runtime@0.40.1

## 0.40.0

### Breaking Changes

- Install `fict` and `@fictjs/runtime` from the 0.40 line. Both peer ranges now start at 0.40.0 and end before 0.41.0.

### Minor Changes

- Use the matching 0.40 client runtime to hydrate compiled text and component chains. Resumability and partial prerendering remain Preview features.

### Patch Changes

- Updated dependencies [8b65f3f, 55d0313, 7f13ec4, 88babae, 7651df9, 764db6b, f9fc24c, 1c5e86a, 05ac943, 8aa2ed9, 58873df, 70b0cb3, c3b2ffd, 514cf85, 7ecf606, 8118cc0]
  - @fictjs/runtime@0.40.0
  - fict@0.40.0

## 0.39.0

### Breaking Changes

- Install `fict` and `@fictjs/runtime` on the 0.39 line. Deploy server HTML, hydration code and any external `fict-stream-runtime.js` together, then refresh cached HTML and stream assets. Suspense patches and compiled fragments now include additional boundary comments.

### Minor Changes

- Use SSR 0.39 with the matching client runtime for fragment hydration and streamed Suspense updates. Resumability and partial prerendering remain Preview features.

### Patch Changes

- 7858e87: Select CommonJS declarations for `require` and ESM declarations for `import` across all typed entry points, including the automatic JSX runtimes. This fixes TypeScript errors in CommonJS projects using Node16 or Node18 module resolution.
- edd20cd: Keep Suspense fallbacks visible until an entire streamed patch has arrived in observer mode. If you serve `fict-stream-runtime.js` separately, update the asset and refresh its cache before deploying the server.
- 5a2d781: Expose `canvas` as an optional peer so `createSSRDocument()` can use an application's installed drawing library under strict Yarn Plug'n'Play. SSR still works without `canvas`.
- 46f28f2: Ship the SSR DOM implementation with a current HTML parser so fresh installs no longer pull in domutils 3. Keep the optional Node canvas integration and the edge entry free of static Node imports.
- 514efe4: Use `renderToString()` and `renderToStream()` in Web projects without installing Node type declarations. `renderToPipeableStream()` continues to accept Node writable streams and HTTP responses.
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

- SSR now requires `@fictjs/runtime@^0.37.0` as a peer. If present, `fict` must also satisfy `^0.37.0`. Upgrade them together so the server render and cleanup use one runtime.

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

- 84a3c75: Preserve carriage returns in server-rendered HTML text and the initial newline in `pre`, `listing` and `textarea` elements, so the browser sees the same text before and after hydration.
- 7891069: Render keyed HTML void elements without inserting hydration markers inside them. Server-rendered lists can now contain uncontrolled inputs.

  The SSR package bundles its void-element check to support the full declared runtime peer range.

- 31d138e: Update the SSR DOM parser to use the fixed `css-what` selector parser through its supported `css-select` dependency.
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

- Adopt runtime 0.33's module-qualified resume lookup for serialized component scopes, preventing
  cross-module resume collisions in bundled SSR applications.

### Patch Changes

- Updated dependencies
  - @fictjs/runtime@0.33.0

## 0.28.5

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

### Breaking Changes

- **Preview resumability:** snapshots are now opt-in. Pass
  `includeSnapshot: true`, compile with `resumable: true`, and install the
  loader from `fict/experimental/loader` or
  `@fictjs/runtime/experimental/loader`. Resumability, snapshot schema v2, and
  partial prerendering remain Preview and outside the Core 1.0 semver promise;
  supported string and streaming SSR no longer emit Preview state by default.

### Minor Changes

- Make legacy `exposeGlobals: true` rendering exclusive from every other SSR
  render, including across loaded package copies. Global descriptors are
  installed and restored transactionally without invoking accessors; ordinary
  render-local SSR still works on a non-extensible process global, while
  compatibility mode fails closed there.
- Reject nonce-free external-runtime shell streams that place incremental
  Preview snapshots in `head`, where an executable mover is required. Strict
  CSP deployments can use `container`/`body` placement or provide a nonce.

### Patch Changes

- Keep overlapping hyphen runs inside serialized comments inert so values such
  as `--->` cannot expose following markup when browser-parsed.
- Serialize reactive HTML selects with browser-compatible first-match,
  unmatched-value, and DOM string semantics, including on server DOMs whose
  `select.value` getter is read-only or whose duplicate selection behavior is
  non-conforming.
- Updated dependencies
- Updated dependencies [1d8200a]
- Updated dependencies [e870ecd]
- Updated dependencies [d5ad9eb]
  - @fictjs/runtime@0.28.0

## 0.27.0

### Breaking Changes

- **Preview — resumable SSR snapshots:** SSR output now writes schema v2. The
  matching client loader rejects missing-version and v1 snapshots by default.
  - Treat the SSR server, cached HTML/PPR/ISR output, client loader, manifest,
    QRL chunks, service-worker document caches, and external stream runtime as
    one build for deploy and rollback, and purge derived documents when
    switching versions.
  - If legacy output must remain, configure the exact migration selected from
    deployment history: `raw-props` for unversioned/v1 writers through v0.21,
    or `encoded-props` for v1 writers from v0.22 through v0.26. Payload shape
    cannot distinguish the formats safely.
  - Use `onSnapshotRejected` for the application-owned CSR fallback after the
    loader disengages.

### Minor Changes

- Escape and validate HTML according to text, attribute, raw-text, script,
  comment, processing-instruction, doctype, and DOM-name context. Void elements,
  plaintext/raw-text hosts, parser-sensitive resumable hosts, and final DOM
  serialization now fail safely instead of producing ambiguous markup.
- Preserve qualified namespace prefixes and HTML/SVG/MathML foreign-content
  transitions in both complete and streamed output, including template content
  and explicitly closed namespaced nodes.
- Wait for asynchronous render work, retain request sessions across async
  continuations, and make CommonJS abort, writer failure, readiness, application
  error callbacks, and cleanup deterministic even when another cleanup path
  throws.
- Split streaming documents only at parser-safe structural boundaries. Patch
  identities are isolated per stream, existing stream runtimes upgrade safely,
  handled Suspense failures settle, and abandoned boundaries no longer retain
  work.
- Scope initial and incremental snapshots to visible patches, refresh scopes
  before emission, preserve nested and dynamic component state, and isolate
  resumable scope identities across renders and concurrent streams.
- Supported SSR API signatures are unchanged.

### Patch Changes

- Updated dependencies:
  - @fictjs/runtime@0.27.0

## 0.26.0

### Minor Changes

- Publish SSR with runtime 0.26.0 so server-rendered and hydrated trees stay
  aligned with the runtime cleanup, hydration/resume validation, loader
  boundary, and SSR session fixes.
  - No SSR API behavior changed in this release.

### Patch Changes

- Updated dependencies
  - @fictjs/runtime@0.26.0

## 0.25.0

### Minor Changes

- Publish SSR with runtime 0.25.0.
  - No SSR API behavior changed in this release.

### Patch Changes

- Updated dependencies
  - @fictjs/runtime@0.25.0

## 0.24.0

### Minor Changes

- Publish SSR with runtime 0.24.0 so server-rendered component trees stay aligned
  with the child-binding untracking fix.
  - No SSR API behavior changed in this release.

### Patch Changes

- Updated dependencies
  - @fictjs/runtime@0.24.0

## 0.23.0

### Minor Changes

- Migrate SSR package builds from `tsup` to `tsdown` while preserving the main,
  experimental, and stream-runtime entrypoints.
  - The publish build still writes the standalone `fict-stream-runtime.js`
    runtime asset after bundling.
  - Development watch mode now uses tsdown's `--on-success` hook to refresh the
    stream runtime asset.

### Patch Changes

- Updated dependencies
  - @fictjs/runtime@0.23.0

## 0.22.0

### Minor Changes

- 235e589: Move the Preview `renderToPartial` API off the `@fictjs/ssr` main export to a
  dedicated `@fictjs/ssr/experimental` entrypoint.
  - Import it from `@fictjs/ssr/experimental` instead of `@fictjs/ssr`.
  - The supported surface — `renderToString`, `renderToStringAsync`,
    `renderToStream`, `renderToPipeableStream`, `renderToDocument`,
    `createSSRDocument` — is unchanged.

  This aligns SSR with the Preview policy (`docs/PREVIEW.md`): Preview APIs are
  reachable only via an `experimental` entrypoint, never a package's main export.
  The implementation moved to an internal `render-core` module that is not part of
  `package.json#exports`.

### Patch Changes

- 699ccae: Fix pipeable SSR streams so downstream writable errors abort the render instead
  of hanging `allReady`.

  When a piped Node writable fails after the shell has flushed, Fict now routes the
  sink error into the render abort path, releases pending backpressure waits, runs
  cleanup, and rejects readiness promises deterministically.

- Updated dependencies [df4ed26]
  - @fictjs/runtime@0.22.0

## 0.21.0

### Minor Changes

- Make DOM globals opt-in, scope manifests to individual render sessions, and harden resumable and streaming coverage for Trusted Types and partial renders.

### Patch Changes

- Updated dependencies
  - @fictjs/runtime@0.21.0

## 0.20.0

### Minor Changes

- Add CSP-safe stream scripts, stream runtime assets, resumable state isolation, backpressure handling, and abort/cancel coverage.

### Patch Changes

- Updated dependencies
  - @fictjs/runtime@0.20.0

## 0.19.0

### Minor Changes

- Publish SSR with the library metadata release train; no SSR runtime behavior changed in this release.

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

- Publish SSR with resumable handler and hydration control-state runtime fixes.

### Patch Changes

- Updated dependencies
  - @fictjs/runtime@0.17.0

## 0.16.0

### Minor Changes

- Publish SSR with map-key validation and tooling analysis updates; no SSR behavior changed.

### Patch Changes

- Updated dependencies
  - @fictjs/runtime@0.16.0

## 0.15.0

### Minor Changes

- Split stream/global helpers and pick up runtime SSR tracking reset behavior.

### Patch Changes

- Updated dependencies
  - @fictjs/runtime@0.15.0

## 0.14.0

### Minor Changes

- Publish SSR with MCP security and parse-diagnostic release updates; no SSR behavior changed.

### Patch Changes

- Updated dependencies
  - @fictjs/runtime@0.14.0

## 0.13.0

### Minor Changes

- Publish SSR with the MCP tooling release train; no SSR behavior changed.

### Patch Changes

- Updated dependencies
  - @fictjs/runtime@0.13.0

## 0.12.0

### Minor Changes

- Publish SSR with strict-guarantee fixture updates; no SSR behavior changed.

### Patch Changes

- Updated dependencies
  - @fictjs/runtime@0.12.0

## 0.11.0

### Minor Changes

- Publish SSR with ownerDocument runtime fixes used by hydrated output.

### Patch Changes

- Updated dependencies
  - @fictjs/runtime@0.11.0

## 0.10.0

### Minor Changes

- Publish SSR with resumable-event and state-write runtime/compiler fixes.

### Patch Changes

- Updated dependencies
  - @fictjs/runtime@0.10.0

## 0.9.0

### Minor Changes

- Harden snapshot resume contract and loader validation.

### Patch Changes

- Updated dependencies
  - @fictjs/runtime@0.9.0

## 0.8.0

### Minor Changes

- Publish SSR with strict guarantee defaults and branch tracking fixes.

### Patch Changes

- Updated dependencies
  - @fictjs/runtime@0.8.0

## 0.7.0

### Minor Changes

- Publish SSR with runtime cleanup/performance and compiler metadata cache fixes.

### Patch Changes

- Updated dependencies
  - @fictjs/runtime@0.7.0

## 0.6.0

### Minor Changes

- Publish SSR with compiler control-flow and HIR compatibility fixes.

### Patch Changes

- Updated dependencies
  - @fictjs/runtime@0.6.0

## 0.5.2

### Patch Changes

- Implement streaming SSR, renderToPartial, file manifests, node backpressure, edge smoke coverage, and preview docs.
- Updated dependencies
  - @fictjs/runtime@0.5.2

## 0.5.1

### Patch Changes

- Publish SSR with effect cleanup and ShadowRoot list fixes; no SSR API changed.
- Updated dependencies
  - @fictjs/runtime@0.5.1

## 0.5.0

### Minor Changes

- Implement core SSR, hydrateComponent, resumable signal names, and SSR event test stability.

### Patch Changes

- Updated dependencies
  - @fictjs/runtime@0.5.0

## 0.4.0

### Minor Changes

- Refresh SSR package metadata for release packaging.

### Patch Changes

- Updated dependencies
  - @fictjs/runtime@0.4.0

## 0.3.0

### Minor Changes

- Publish SSR with reactive behavior, router, testing-library, devtools, and Vite metadata updates from the release train.

## 0.2.3

### Patch Changes

- Publish SSR with cross-module reactive metadata and dynamic key narrowing fixes.

## 0.2.2

### Patch Changes

- Publish SSR with key narrowing, transform cache, literal support, destructuring assignments, and store cache fixes.

## 0.2.1

### Patch Changes

- Publish SSR with the HIR optimizer, `@fictReturn`, and macro state and memo fixes.

## 0.2.0

### Minor Changes

- Publish SSR with compiler/runtime integration, suspension handling, sourcemap, and e2e coverage fixes.

## 0.1.0

### Minor Changes

- Publish SSR with DOM binding, lifecycle, createRoot inheritance, and runtime stability fixes.

## 0.0.15

### Patch Changes

- Publish SSR with props API fixes and initial router package scaffolding.

## 0.0.14

### Patch Changes

- Publish SSR with delegated event, prop API, signal export, and state refactors.

## 0.0.13

### Patch Changes

- Publish SSR with SSA/destructuring, unkeyed list rendering, and dev-mode size fixes.

## 0.0.12

### Patch Changes

- Publish SSR with runtime ESM key, disposal, reorder, and package metadata fixes.

## 0.0.11

### Patch Changes

- Publish SSR with event handler invocation and effect cleanup fixes.

## 0.0.10

### Patch Changes

- Publish SSR with early integration and performance fixes.

## 0.0.9

### Patch Changes

- Publish SSR with sourcemap, host root, SVG, and list rendering fixes.

## 0.0.8

### Patch Changes

- Publish SSR with reactivity semantics, `$state`, hooks, and store dependency fixes.

## 0.0.7

### Patch Changes

- Fix SSR package configuration for published package resolution.

## 0.0.6

### Patch Changes

- Align SSR package configuration and version metadata for the release.

## 0.0.5

### Patch Changes

- Fix compiler hoisted-function handling.

## 0.0.4

### Patch Changes

- Fix runtime event handler behavior.
- Fix compiler accessor handling.
