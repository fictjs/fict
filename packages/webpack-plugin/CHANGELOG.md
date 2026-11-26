# @fictjs/webpack-plugin

## 0.37.0-rc.0

### Minor Changes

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

- 0296200: Require a shared Core 1 runtime for SSR and the router. Both expose the application
  runtime as a peer and accept standalone runtime consumers. The webpack adapter
  moves its compiler dependency to Core 1 in the new companion line. The testing
  library retains its existing supported range and also accepts Core 1 candidates.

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

- Use compiler 0.33 so keyed block-bodied `.map()` callbacks retain list reconciliation when they
  declare unrelated local bindings.

### Patch Changes

- Updated dependencies
  - @fictjs/compiler@0.33.0

## 0.32.0

### Patch Changes

- 8982f34: Use compatible Core dependency ranges so Satellite packages are not released solely to
  follow a compatible Core version change.
- Derive native compiler development metadata from Webpack's resolved mode unless the user
  explicitly supplies `compiler.dev`.
- Require a target-compatible loader to lower standard decorators before the Fict loader runs.
- Validate restored metadata schemas and package export keys, reject encoded path separators, and
  await stable watcher snapshots before publishing incremental module metadata.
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

## 0.28.3

### Patch Changes

- @fictjs/compiler@0.30.1

## 0.28.2

### Patch Changes

- Updated dependencies [901347c]
  - @fictjs/compiler@0.30.0

## 0.28.1

### Patch Changes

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

### Minor Changes

- Accept Babel's valid empty-string transform result for empty source modules.
  Empty Webpack entries now compile successfully instead of being reported as
  missing compiler output.

### Patch Changes

- Updated dependencies
- Updated dependencies [1d8200a]
  - @fictjs/babel-preset@0.28.0
  - @fictjs/compiler@0.28.0

## 0.27.0

### Minor Changes

- Introduce the Webpack 5 plugin and loader for Fict compiler transforms.
  Dependency metadata is prepared before importers, including cold builds and
  circular module graphs.
- Persist local metadata and importer fingerprints in Webpack module build
  information so watch rebuilds and filesystem-cache restores keep unchanged
  importers correct. Cache schema migrations, invalidation, and Node 22 package
  lookup behavior now converge deterministically.
- Resolve published `fict.metadata`/`fict.exports` package metadata through
  canonical exports, legacy package boundaries, and supported renamed CommonJS
  externals. Every consulted manifest and sidecar is tracked as a Webpack
  dependency, while ambiguous aliases, virtual filesystems, and unsupported
  resolver/output configurations fail closed.
- Key metadata by module identity and resource query, follow rewritten metadata
  requests, preserve static ESM and CTS `import = require` edges, and isolate
  variant builds without leaking metadata between modules.
- Preserve supported decorator syntax for a downstream Babel or TypeScript
  loader to lower, and accept CommonJS top-level returns.
- Explicitly reject `resumable: true` and user-provided `publicModuleId`
  because this integration does not yet emit split handler chunks or a
  resumability manifest. Use `@fictjs/vite-plugin` for resumable builds.

### Patch Changes

- Updated dependencies:
  - @fictjs/babel-preset@0.27.0
  - @fictjs/compiler@0.27.0
