# @fictjs/testing-library

## 0.40.1

### Patch Changes

- Run component and hook tests with the Fict 0.40.1 release. Existing test helpers and the supported runtime range are unchanged.

## 0.40.0

### Minor Changes

- Use the testing library with the 0.40 runtime to exercise component setup, updates and cleanup. Its public helpers and supported runtime range are unchanged.

## 0.39.0

### Minor Changes

- Update the testing examples for Fict 0.39. Pass a hook directly to `renderHook` with `initialProps` and use runtime signals inside `testEffect`. The testing API and supported runtime range are unchanged.

## 0.38.0

### Minor Changes

- fix

## 0.37.0

### Minor Changes

- 91410b4: Require a shared 0.37 runtime for SSR and the router. Both expose the
  application runtime as a peer and accept standalone runtime consumers. The webpack
  adapter uses the 0.37 compiler. The testing library retains its existing supported range
  and also accepts Core 1 candidates. The application and its companions select the same
  runtime when multiple compatible candidates are available.

## 0.36.0

### Minor Changes

- fix

## 0.35.0

### Minor Changes

- fix

## 0.34.0

### Patch Changes

- Align the testing utilities package version with the Fict 0.34 release.

## 0.33.0

### Minor Changes

- Align the testing utilities with the Fict 0.33 release; helper APIs and runtime peer
  compatibility remain unchanged.

## 0.28.1

### Patch Changes

- fix

## 0.28.0

### Minor Changes

- Make `waitForCondition` reject with an error thrown by any polling attempt,
  not only the initial synchronous check, and cancel the remaining timer after
  resolve, timeout, or failure so a settled wait cannot keep polling.

## 0.27.0

### Minor Changes

- Publish the testing library with the 0.27 release train. No testing utility
  runtime or API behavior changed.

### Patch Changes

- Publish condition-specific CommonJS declarations so TypeScript Node16/NodeNext
  consumers resolve the testing library through `require.types` and generated
  `.d.cts` output.

## 0.26.0

### Minor Changes

- Publish the testing library with the 0.26 release train.
  - No testing utility API behavior changed in this release.

## 0.25.0

### Minor Changes

- Publish the testing library with the 0.25 release train.
  - No testing utility API behavior changed in this release.

## 0.24.0

### Minor Changes

- Publish the testing library with the 0.24 release train.
  - No testing utility API behavior changed in this release.

## 0.23.0

### Minor Changes

- Migrate the testing library build from `tsup` to `tsdown` while preserving the
  CJS/ESM testing utility entrypoints and declaration output.
  - No testing utility API behavior changed in this release.

## 0.22.0

### Minor Changes

- Publish the testing library with the 0.22 release train; no testing utility
  API behavior changed in this release.

## 0.21.0

### Minor Changes

- Publish the testing library with the 0.21 release train; no testing API behavior changed in this release.

## 0.20.0

### Minor Changes

- Publish the testing library with runtime and SSR 0.20 compatibility; no testing API behavior changed in this release.

## 0.19.0

### Minor Changes

- Publish the testing library with the package metadata release train; no testing API behavior changed in this release.

## 0.18.0

### Patch Changes

- Publish testing utilities with the strict diagnostics release train; no testing API behavior changed.

## 0.17.1

### Patch Changes

- Publish testing utilities with the runtime cleanup and compiler control-flow patch release; no testing API behavior changed.

## 0.17.0

### Minor Changes

- Publish testing utilities with resumable event and hydration runtime fixes.

## 0.16.0

### Minor Changes

- Publish testing utilities with map-key diagnostics and analyzer tooling updates.

## 0.15.0

### Minor Changes

- Execute renderHook wrapper children in tree.

## 0.14.0

### Minor Changes

- Publish testing utilities with MCP security and runtime lint-cleanup release updates.

## 0.13.0

### Minor Changes

- Publish testing utilities with the MCP tooling release train.

## 0.12.0

### Minor Changes

- Publish testing utilities with strict-guarantee fixture and callback-host diagnostic fixes.

## 0.11.0

### Minor Changes

- Publish testing utilities with ownerDocument runtime fixes.

## 0.10.0

### Minor Changes

- Publish testing utilities with resumable-event, keyed-list, and state-write runtime/compiler fixes.

## 0.9.0

### Minor Changes

- Publish testing utilities with strict guarantee defaults and tracked branch patching fixes.

## 0.8.0

### Minor Changes

- Publish testing utilities with HIR fuzz and alias diagnostic compiler fixes.

## 0.7.0

### Minor Changes

- Publish testing utilities with runtime cleanup/performance and compiler metadata fixes.

## 0.6.0

### Minor Changes

- Publish testing utilities with control-flow and HIR compiler fixes.

## 0.5.2

### Patch Changes

- Publish testing utilities with SSR streaming and renderToPartial updates.

## 0.5.1

### Patch Changes

- Publish testing utilities with effect cleanup and ShadowRoot list fixes.

## 0.5.0

### Minor Changes

- Add testing-library documentation and broader test coverage.

## 0.4.0

### Minor Changes

- Refresh testing-library package metadata for release packaging.

## 0.3.0

### Minor Changes

- Implement the base testing API, ErrorBoundary and Suspense utilities, and testEffect error handling.

### Patch Changes

- Updated dependencies
  - @fictjs/runtime@0.3.0

## 0.2.3

### Patch Changes

- Publish testing utilities with cross-module reactive metadata and dynamic key narrowing fixes.

## 0.2.2

### Patch Changes

- Publish testing utilities with key narrowing, transform cache, literal support, destructuring assignments, and store cache fixes.

## 0.2.1

### Patch Changes

- Publish testing utilities with the HIR optimizer, `@fictReturn`, and macro state and memo fixes.

## 0.2.0

### Minor Changes

- Publish testing utilities with compiler/runtime integration, suspension handling, sourcemap, and e2e coverage fixes.

## 0.1.0

### Minor Changes

- Publish testing utilities with DOM binding, lifecycle, createRoot inheritance, and runtime stability fixes.

## 0.0.15

### Patch Changes

- Publish testing utilities with props API fixes and initial router package scaffolding.

## 0.0.14

### Patch Changes

- Publish testing utilities with delegated event, prop API, signal export, and state refactors.

## 0.0.13

### Patch Changes

- Publish testing utilities with SSA/destructuring, unkeyed list rendering, and dev-mode size fixes.

## 0.0.12

### Patch Changes

- Publish testing utilities with runtime ESM key, disposal, reorder, and package metadata fixes.

## 0.0.11

### Patch Changes

- Publish testing utilities with event handler invocation and effect cleanup fixes.

## 0.0.10

### Patch Changes

- Publish testing utilities with early integration and performance fixes.

## 0.0.9

### Patch Changes

- Publish testing utilities with sourcemap, host root, SVG, and list rendering fixes.

## 0.0.8

### Patch Changes

- Publish testing utilities with reactivity semantics, `$state`, hooks, and store dependency fixes.

## 0.0.7

### Patch Changes

- Fix testing-library package configuration for published package resolution.

## 0.0.6

### Patch Changes

- Align testing-library package configuration and version metadata for the release.

## 0.0.5

### Patch Changes

- Fix compiler hoisted-function handling.

## 0.0.4

### Patch Changes

- Fix runtime event handler behavior.
- Fix compiler accessor handling.
