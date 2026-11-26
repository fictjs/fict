# @fictjs/vite-plugin

## 1.0.0-rc.0

### Major Changes

- 3079ec3: Freeze the Core 1.x public API and compiler ABI. Upgrade the Core packages together.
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

### Patch Changes

- Updated dependencies [1fef9db]
- Updated dependencies [f82f0f0]
- Updated dependencies [3079ec3]
  - @fictjs/compiler@1.0.0-rc.0

## 0.36.0

### Minor Changes

- fix

### Patch Changes

- Updated dependencies
  - @fictjs/compiler@0.36.0

## 0.35.0

### Minor Changes

- fix

### Patch Changes

- Updated dependencies
  - @fictjs/compiler@0.35.0

## 0.34.0

### Minor Changes

- Use compiler 0.34's frontend and analysis reuse and faster alias processing for Fict module
  transforms.

### Patch Changes

- Pick up compiler fixes for expression evaluation, pure-scope exceptions and allocation
  identity, and inferred function and class names in reactive assignments.
- Updated dependencies
  - @fictjs/compiler@0.34.0

## 0.33.0

### Minor Changes

- Use compiler 0.33 to emit module-qualified resumable identities, preserve keyed block-bodied
  `.map()` lowering, and fail strict builds when automatically selected handlers cannot be
  extracted safely.

### Patch Changes

- Updated dependencies
  - @fictjs/compiler@0.33.0

## 0.32.0

### Patch Changes

- Derive native compiler development metadata from Vite's resolved command and mode unless the
  user explicitly supplies `compiler.dev`.
- Require a target-compatible pre-transform for standard decorators before native Fict
  compilation.
- Harden package import/export metadata discovery across file URLs, Vite-resolved package entries,
  regex aliases, and opaque URI schemes; malformed or non-invertible package targets now fail
  closed instead of entering the compiler graph.
- Preserve partial metadata states and invalidate compiler generations consistently across package
  metadata changes, missing-boundary recovery, and full-reload HMR.
- Updated dependency:
  - `@fictjs/compiler@0.32.0`

## 0.31.0

### Breaking Changes

- Remove the legacy TypeScript/Babel compiler stack and make the Rust native compiler mandatory.
  - `@fictjs/compiler` now exposes only the Rust request API; `./legacy` and `createFictPlugin` are removed.
  - `@fictjs/vite-plugin` no longer accepts legacy or shadow backend selection and always uses the native compiler.
  - `@fictjs/webpack-plugin` no longer provides the Babel preset/legacy loader path and requires the native compiler.
  - `@fictjs/babel-preset` is retired; `0.30.1` remains the final legacy-compatible release and rollback target.

  Follow `docs/migration-guide.md` before upgrading. Native compiler installation failures now fail closed instead of falling back to Babel.

### Patch Changes

- Updated dependencies
  - @fictjs/compiler@0.31.0

## 0.30.1

### Patch Changes

- @fictjs/compiler@0.30.1

## 0.30.0

### Minor Changes

- 901347c: Complete the first stable Rust-default compatibility window with immutable
  publication and real-consumer evidence while retaining whole-build legacy
  rollback.

### Patch Changes

- Updated dependencies [901347c]
  - @fictjs/compiler@0.30.0

## 0.29.0

### Minor Changes

- 192cf64: Add the native compiler beta and privacy-safe `shadow` Vite backend with
  versioned difference allowlisting, CI candidate evidence, performance/RSS
  budgets, and whole-build rollback verification. Announce the bounded
  deprecation of the legacy-only Babel preset with one development warning per
  process.
- c8ab75e: Make the OXC/Rust compiler the package-root and Vite default for the 0.29.0
  compatibility release while retaining explicit whole-build legacy rollback.

### Patch Changes

- 192cf64: Expose the Git revision embedded in controlled native compiler builds and bind
  Rust rollout evidence to that exact revision before a candidate can be sealed.
- 192cf64: Require Rust-default approval to bind an intact 8-target by 2-Node native
  certification to the exact consecutive rollout candidate source and build.
- 192cf64: Avoid evaluating Babel and the legacy compiler when Vite runs the Rust backend,
  including cached TSX and structured Preview handler paths.
- Updated dependencies [192cf64]
- Updated dependencies [192cf64]
- Updated dependencies [192cf64]
- Updated dependencies [192cf64]
- Updated dependencies [192cf64]
- Updated dependencies [192cf64]
- Updated dependencies [192cf64]
- Updated dependencies [192cf64]
- Updated dependencies [192cf64]
- Updated dependencies [192cf64]
- Updated dependencies [c8ab75e]
- Updated dependencies [192cf64]
- Updated dependencies [192cf64]
- Updated dependencies [192cf64]
- Updated dependencies [192cf64]
- Updated dependencies [192cf64]
- Updated dependencies [192cf64]
- Updated dependencies [192cf64]
  - @fictjs/compiler@0.29.0

## 0.28.0

### Breaking Changes

- **Preview resumability:** update loader imports to
  `fict/experimental/loader` or `@fictjs/runtime/experimental/loader`. Runtime
  family detection and dependency optimization now use and exclude only these
  experimental loader entrypoints.

### Minor Changes

- Preserve named default function and class declarations referenced by
  extracted handlers. Function-splitting builds now emit the required bridge
  export/import instead of producing a handler chunk with a missing local
  dependency.
- Mark function splitting and public resumable identity options as experimental
  when they participate in the Preview resumability pipeline. Normal Vite
  transforms remain unchanged when resumability is disabled.

### Patch Changes

- Updated dependencies
- Updated dependencies [1d8200a]
  - @fictjs/compiler@0.28.0

## 0.27.0

### Minor Changes

- Compile Fict macros in `.ts`, `.tsx`, `.js`, `.jsx`, `.mjs`,
  `.cjs`, `.mts`, and `.cts` modules by default, with TypeScript lowering
  before Fict analysis. Preserve import elision, CTS module syntax, decorators,
  and downstream Vite transforms.
- Honor project-root-anchored include/exclude globs and resource suffixes while
  skipping declaration files, linked framework build artifacts, and opaque
  resource queries. Invalidated dev requests and TypeScript project/config
  changes now rebuild against the current generation.
- Generate checkout-independent public module and split-handler identities,
  retain variant/query distinctions and QRL flags, preserve logical symlink
  ownership, and serve generation-scoped dev handler URLs. Resumable builds
  without a serviceable project root now fail closed.
- Prepare dependency metadata before clean importer transforms and keep library
  metadata scoped to the correct public facade. Namespace exports, entry
  aliases, wildcard exports, sibling handlers, pass-through modules, declared
  sidecars, partial graphs, and authoritative empty metadata now publish and
  invalidate consistently.
- Contain metadata resolution misses and retired warmups, preserve compiler
  callbacks and pre-transforms on reuse, and merge configuration arrays only
  once.
- Publish condition-specific `.d.cts` declarations and use patched Babel/Vite
  dependency releases.

### Patch Changes

- Updated dependencies:
  - @fictjs/compiler@0.27.0

## 0.26.0

### Minor Changes

- Publish the Vite plugin with compiler 0.26.0.
  - No Vite plugin API behavior changed in this release.

### Patch Changes

- Updated dependencies
  - @fictjs/compiler@0.26.0

## 0.25.0

### Minor Changes

- Publish the Vite plugin with compiler 0.25.0 so Vite builds pick up the
  codegen context and hook return accessor fixes.
  - No Vite plugin API behavior changed in this release.

### Patch Changes

- Updated dependencies
  - @fictjs/compiler@0.25.0

## 0.24.0

### Minor Changes

- Publish the Vite plugin with compiler 0.24.0.
  - No Vite plugin API behavior changed in this release.

### Patch Changes

- Updated dependencies
  - @fictjs/compiler@0.24.0

## 0.23.0

### Minor Changes

- Migrate the Vite plugin build from `tsup` to `tsdown` while preserving
  CJS/ESM outputs, declaration files, sourcemaps, compiler externalization, and
  package metadata support.

### Patch Changes

- Updated dependencies
  - @fictjs/compiler@0.23.0

## 0.22.0

### Minor Changes

- Include strict-guarantee environment flags in transform cache keys and publish
  the Vite plugin with compiler 0.22 so strict and non-strict builds cannot reuse
  stale transform output across modes.

### Patch Changes

- Updated dependencies [df4ed26]
  - @fictjs/compiler@0.22.0

## 0.21.0

### Minor Changes

- Harden function splitting by resolving handler helpers and dependencies through Babel scope analysis, preserving split sourcemaps, and documenting module-local dependency behavior.

### Patch Changes

- Updated dependencies
  - @fictjs/compiler@0.21.0

## 0.20.0

### Minor Changes

- Consume and publish library metadata, skip virtual module optimization when appropriate, and keep declaration output rooted correctly for library builds.

### Patch Changes

- Updated dependencies
  - @fictjs/compiler@0.20.0

## 0.19.0

### Minor Changes

- Emit library metadata assets and declarations, and harden cache fingerprinting for remapped package metadata.

### Patch Changes

- Updated dependencies
  - @fictjs/compiler@0.19.0

## 0.18.0

### Patch Changes

- Updated dependencies
  - @fictjs/compiler@0.18.0

## 0.17.1

### Patch Changes

- Fix standard `fict` app installs so compiler-generated helpers resolve through `fict/internal` and `fict/loader` instead of requiring a separate top-level `@fictjs/runtime` install. This also adds the new `fict/internal`, `fict/internal/list`, and `fict/loader` bridge entrypoints and updates docs/examples to use the main `fict` package consistently.
- Updated dependencies
  - @fictjs/compiler@0.17.1

## 0.17.0

### Minor Changes

- Restore split handlers from transform cache and pick up module-QRL resumable handler output.

### Patch Changes

- Updated dependencies
  - @fictjs/compiler@0.17.0

## 0.16.0

### Minor Changes

- Publish plugin with map-key and tooling-analysis compiler output; no plugin runtime behavior changed.

### Patch Changes

- Updated dependencies
  - @fictjs/compiler@0.16.0

## 0.15.0

### Minor Changes

- Reset transform metadata between builds and preserve compiler dependency and spread semantics.

### Patch Changes

- Updated dependencies
  - @fictjs/compiler@0.15.0

## 0.14.0

### Minor Changes

- Preserve parse error causes for Vite diagnostics.

### Patch Changes

- Updated dependencies
  - @fictjs/compiler@0.14.0

## 0.13.0

### Minor Changes

- Publish plugin with the MCP launch release train; no plugin behavior changed in this release.

### Patch Changes

- Updated dependencies
  - @fictjs/compiler@0.13.0

## 0.12.0

### Minor Changes

- Publish plugin with the strict diagnostic compiler release; no plugin behavior changed in this release.

### Patch Changes

- Updated dependencies
  - @fictjs/compiler@0.12.0

## 0.11.0

### Minor Changes

- Publish plugin with ownerDocument/runtime and compiler callback fixes used by transformed output.

### Patch Changes

- Updated dependencies
  - @fictjs/compiler@0.11.0

## 0.10.0

### Minor Changes

- Publish plugin with resumable-event, keyed-list, and state-write compiler fixes used by transformed output.

### Patch Changes

- Updated dependencies
  - @fictjs/compiler@0.10.0

## 0.9.0

### Minor Changes

- Publish plugin with strict guarantee defaults and compiler config profile updates.

### Patch Changes

- Updated dependencies
  - @fictjs/compiler@0.9.0

## 0.8.0

### Minor Changes

- Publish plugin with HIR fuzz and alias diagnostic compiler fixes.

### Patch Changes

- Updated dependencies
  - @fictjs/compiler@0.8.0

## 0.7.0

### Minor Changes

- Publish plugin with compiler metadata cache and codegen refactor updates.

### Patch Changes

- Updated dependencies
  - @fictjs/compiler@0.7.0

## 0.6.0

### Minor Changes

- Publish plugin with control-flow, HIR, and Babel compatibility compiler fixes.

### Patch Changes

- Updated dependencies
  - @fictjs/compiler@0.6.0

## 0.5.2

### Patch Changes

- Handle SSR logging during the streaming and renderToPartial updates.
- Updated dependencies
  - @fictjs/compiler@0.5.2

## 0.5.1

### Patch Changes

- Publish plugin with the Fict cleanup and router type patch; no plugin behavior changed in this patch.
- Updated dependencies
  - @fictjs/compiler@0.5.1

## 0.5.0

### Minor Changes

- Publish plugin with the SSR, router, and testing-library release train; no plugin behavior changed in this release.

### Patch Changes

- Updated dependencies
  - @fictjs/compiler@0.5.0

## 0.4.0

### Minor Changes

- Refresh plugin package metadata for release packaging.

### Patch Changes

- Updated dependencies
  - @fictjs/compiler@0.4.0

## 0.3.0

### Minor Changes

- Add cross-module metadata resolution used by Vite transforms.

### Patch Changes

- Updated dependencies
  - @fictjs/compiler@0.3.0

## 0.2.3

### Patch Changes

- Publish plugin with compiler cross-module metadata and dynamic key narrowing fixes.
- Updated dependencies
  - @fictjs/compiler@0.2.3

## 0.2.2

### Patch Changes

- Add incremental TypeScript project support and transform cache coverage.
- Updated dependencies
  - @fictjs/compiler@0.2.2

## 0.2.1

### Patch Changes

- Publish plugin with the HIR optimizer, `@fictReturn`, and macro state and memo fixes.
- Updated dependencies
  - @fictjs/compiler@0.2.1

## 0.2.0

### Minor Changes

- Publish plugin with compiler/runtime integration, suspension handling, sourcemap, and e2e coverage fixes.

### Patch Changes

- Updated dependencies
  - @fictjs/compiler@0.2.0

## 0.1.0

### Minor Changes

- Publish plugin with DOM binding, lifecycle, createRoot inheritance, and runtime stability fixes.

### Patch Changes

- Updated dependencies
  - @fictjs/compiler@0.1.0

## 0.0.15

### Patch Changes

- Publish plugin with props API fixes and initial router package scaffolding.
- Updated dependencies
  - @fictjs/compiler@0.0.15

## 0.0.14

### Patch Changes

- Publish plugin with delegated event, prop API, signal export, and state refactors.
- Updated dependencies
  - @fictjs/compiler@0.0.14

## 0.0.13

### Patch Changes

- Publish plugin with SSA/destructuring, unkeyed list rendering, and dev-mode size fixes.
- Updated dependencies
  - @fictjs/compiler@0.0.13

## 0.0.12

### Patch Changes

- Publish plugin with runtime ESM key, disposal, reorder, and package metadata fixes.
- Updated dependencies
  - @fictjs/compiler@0.0.12

## 0.0.11

### Patch Changes

- Publish plugin with event handler invocation and effect cleanup fixes.
- Updated dependencies
  - @fictjs/compiler@0.0.11

## 0.0.10

### Patch Changes

- Publish plugin with early integration and performance fixes.
- Updated dependencies
  - @fictjs/compiler@0.0.10

## 0.0.9

### Patch Changes

- Publish plugin with sourcemap, host root, SVG, and list rendering fixes.
- Updated dependencies
  - @fictjs/compiler@0.0.9

## 0.0.8

### Patch Changes

- Publish plugin with reactivity semantics, `$state`, hooks, and store dependency fixes.
- Updated dependencies
  - @fictjs/compiler@0.0.8

## 0.0.7

### Patch Changes

- Fix Vite plugin configuration for published package resolution.
- Updated dependencies
  - @fictjs/compiler@0.0.7

## 0.0.6

### Patch Changes

- Align Vite plugin configuration and version metadata for the release.
- Updated dependencies
  - @fictjs/compiler@0.0.6

## 0.0.5

### Patch Changes

- Fix compiler hoisted-function handling.
- Updated dependencies
  - @fictjs/compiler@0.0.5

## 0.0.4

### Patch Changes

- Fix runtime event handler behavior.
- Fix compiler accessor handling.
- Updated dependencies
  - @fictjs/compiler@0.0.4
