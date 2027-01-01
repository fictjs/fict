# @fictjs/eslint-plugin

## 0.40.1

### Patch Changes

- Keep the ESLint plugin aligned with Fict 0.40.1. Existing rule settings continue to work.

## 0.40.0

### Minor Changes

- Keep the ESLint plugin aligned with the 0.40 compiler and runtime. Existing rules and recommended settings are unchanged.

## 0.39.0

### Patch Changes

- 7858e87: Select CommonJS declarations for `require` and ESM declarations for `import` across all typed entry points, including the automatic JSX runtimes. This fixes TypeScript errors in CommonJS projects using Node16 or Node18 module resolution.
- c58a15f: Keep the ESLint plugin on the same version as the compiler and runtime for this Core release. Existing rules and recommended settings are unchanged.

## 0.38.0

### Minor Changes

- fix

## 0.37.0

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

- 563a97e: Give actionable guidance for retained reactive values and callbacks. Recognize inline fallback functions on the official ErrorBoundary in compiler and lint diagnostics.

## 0.36.0

### Minor Changes

- fix

## 0.35.0

### Minor Changes

- fix

## 0.34.0

### Patch Changes

- Align the lint package version with the Fict 0.34 release.

## 0.33.0

### Minor Changes

- Align the lint package with the Fict 0.33 Core release; rule behavior and public configuration
  remain unchanged.

## 0.32.0

### Patch Changes

- Extend `no-state-destructure-write` across direct and destructured `$state` aliases, nested
  member assignments, updates, deletes, and mutating array methods so lint diagnostics match the
  compiler's read-only reactive-alias contract.
- Recognize hook names beginning with `use` followed by an uppercase letter, digit, or underscore,
  matching the compiler's component and hook classification.

## 0.31.0

## 0.30.1

## 0.30.0

## 0.29.0

## 0.28.0

### Breaking Changes

- `configs.recommended` is now an ESLint flat-config object. Import the plugin
  and use `fict.configs.recommended` directly in `eslint.config.js`; consumers
  using legacy `.eslintrc` `extends` must migrate before upgrading.

### Minor Changes

- Register the Fict plugin, JSX parser options, and recommended rules from the
  flat config so it works without a separate `plugins` declaration on ESLint
  9 and newer.
- Resolve state and props references by lexical binding rather than identifier
  text. Shadowed variables no longer inherit diagnostics from an outer Fict
  binding, while direct assignments, updates, deletes, nested/default
  destructuring writes, and unsafe props spreads are checked consistently.

## 0.27.0

### Minor Changes

- Publish the ESLint plugin with the Core 0.27 release train so its diagnostics
  remain version-aligned with the compiler. No lint rule, option, or diagnostic
  behavior changed in this release.

## 0.26.0

### Minor Changes

- Publish the ESLint plugin with the 0.26 release train.
  - No lint rule behavior changed in this release.

## 0.25.0

### Minor Changes

- Publish the ESLint plugin with the 0.25 release train.
  - No lint rule behavior changed in this release.

## 0.24.0

### Minor Changes

- Publish the ESLint plugin with the 0.24 release train.
  - No lint rule behavior changed in this release.

## 0.23.0

### Minor Changes

- Migrate the ESLint plugin build from `tsup` to `tsdown` while preserving the
  CJS/ESM plugin entrypoints and declaration output.
  - No lint rule behavior changed in this release.

## 0.22.0

### Minor Changes

- Publish the lint plugin with the 0.22 release train; no lint rule behavior
  changed in this release.

## 0.21.0

### Minor Changes

- Publish the lint plugin with the 0.21 release train; no rule behavior changed in this release.

## 0.20.0

### Minor Changes

- Publish the lint plugin with the compiler and diagnostics updates from the 0.20 release train; no rule behavior changed.

## 0.19.0

### Minor Changes

- Publish the lint plugin with the package metadata release train; no rule behavior changed in this release.

## 0.18.0

### Patch Changes

- Publish the lint plugin with the strict diagnostics release train; no rule behavior changed.

## 0.17.1

### Patch Changes

- Publish the lint plugin with the runtime cleanup and compiler control-flow patch release; no rule behavior changed.

## 0.17.0

### Minor Changes

- Publish the lint plugin with resumable handler QRL, split-handler cache, and hydration control-state fixes from the release train.

## 0.16.0

### Minor Changes

- Publish the lint plugin with map-key validation, tooling-analysis APIs, and editor analyzer updates from the release train.

## 0.15.0

### Minor Changes

- Publish the lint plugin with dependency-walking, metadata-reset, handler cleanup, and spread semantics fixes from the release train.

## 0.14.0

### Minor Changes

- Publish the lint plugin with MCP security hardening, parse-error preservation, and lint-cleanup fixes from the release train.

## 0.13.0

### Minor Changes

- Publish the lint plugin with the MCP docs, autofixer, playground-link, streamable HTTP, and docs-search release train.

## 0.12.0

### Minor Changes

- Publish the lint plugin with strict-guarantee fixture and callback-host diagnostic fixes from the release train.

## 0.11.0

### Minor Changes

- Publish the lint plugin with skill-library, ownerDocument rendering, and logical hook diagnostic fixes from the release train.

## 0.10.0

### Minor Changes

- Publish the lint plugin with resumable-event, keyed-list, state-write, playground, and devtools updates from the release train.

## 0.9.0

### Minor Changes

- Publish the lint plugin with strict guarantee defaults, tracked branch patching, and SSR resume contract hardening from the release train.

## 0.8.0

### Minor Changes

- Publish the lint plugin with HIR fuzz invariant and alias diagnostic fixes from the release train.

## 0.7.0

### Minor Changes

- Publish the lint plugin with compiler metadata cache, reactive control-flow, and runtime cleanup and performance fixes from the release train.

## 0.6.0

### Minor Changes

- Publish the lint plugin with control-flow lowering, HIR object method and accessor support, and Babel compatibility fixes from the release train.

## 0.5.2

### Patch Changes

- Publish the lint plugin with SSR streaming, renderToPartial, manifest, and backpressure updates from the release train.

## 0.5.1

### Patch Changes

- Publish the lint plugin with router typing, effect cleanup, list rest parameter, and ShadowRoot list fixes from the release train.

## 0.5.0

### Minor Changes

- Publish the lint plugin with core SSR, hydration, router, and testing-library updates from the release train.

## 0.4.0

### Minor Changes

- Refresh package metadata for the release pipeline.

## 0.3.0

### Minor Changes

- Publish the lint plugin with reactive behavior, router, testing-library, devtools, and Vite metadata updates from the release train.

## 0.2.3

### Patch Changes

- Publish the lint plugin with cross-module reactive metadata and dynamic key narrowing fixes.

## 0.2.2

### Patch Changes

- Publish the lint plugin with key narrowing, transform cache, literal support, destructuring assignments, and store cache fixes.

## 0.2.1

### Patch Changes

- Publish the lint plugin with the HIR optimizer, `@fictReturn`, and macro state and memo fixes.

## 0.2.0

### Minor Changes

- Publish the lint plugin with compiler/runtime integration, suspension handling, sourcemap, and e2e coverage fixes.

## 0.1.0

### Minor Changes

- Publish the lint plugin with DOM binding, lifecycle, createRoot inheritance, and runtime stability fixes.

## 0.0.15

### Patch Changes

- Publish the lint plugin with props API fixes and initial router package scaffolding.

## 0.0.14

### Patch Changes

- Publish the lint plugin with delegated event, prop API, signal export, and state refactors.

## 0.0.13

### Patch Changes

- Publish the lint plugin with SSA/destructuring, unkeyed list rendering, and dev-mode size fixes.

## 0.0.12

### Patch Changes

- Publish the lint plugin with runtime ESM key, disposal, reorder, and package metadata fixes.

## 0.0.11

### Patch Changes

- Publish the lint plugin with event handler invocation and effect cleanup fixes.

## 0.0.10

### Patch Changes

- Publish the lint plugin with early integration and performance fixes.

## 0.0.9

### Patch Changes

- Publish the lint plugin with sourcemap, host root, SVG, and list rendering fixes.

## 0.0.8

### Patch Changes

- Publish the lint plugin with reactivity semantics, `$state`, hooks, and store dependency fixes.

## 0.0.7

### Patch Changes

- Fix lint plugin configuration for published package resolution.

## 0.0.6

### Patch Changes

- Align lint plugin configuration and version metadata for the release.

## 0.0.5

### Patch Changes

- Fix compiler hoisted-function handling.

## 0.0.4

### Patch Changes

- Fix runtime event handler behavior.
- Fix compiler accessor handling.
