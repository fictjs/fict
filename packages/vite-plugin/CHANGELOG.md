# @fictjs/vite-plugin

## 0.40.1

### Patch Changes

- 4070ef0: Resolve reactive metadata from the original package when Vite pre-bundles a dependency. Derived values from hooks now stay reactive across development server restarts without an `optimizeDeps.exclude` entry.

  Keep Vite 7 watchers closed when pending requests finish and allow Vite 8 to resolve HTML entry points during a full reload.

- Updated dependencies
  - @fictjs/compiler@0.40.1

## 0.40.0

### Breaking Changes

- Strict builds can now report `FICT-R006` when a setup value captures a reactive read through a static object member or a forwarding module. Read the value in JSX or `$memo` to keep it live. Use `untrack` for an intentional snapshot.

### Minor Changes

- 410fd78: On Vite 7.0.6 or later, opt into experimental `statePreservingHmr: true` to retain local scalar state across compatible TSX edits. Each edited leaf runs cleanup before creating fresh handlers and effects. Incompatible edits reload the page. Production builds omit the refresh code.

### Patch Changes

- dced28e: Fix intermittent missing local module metadata errors when Vite transforms multiple importers of a shared dependency concurrently, including SSR builds with eager `import.meta.glob` imports.
- f6fba0a: Invalidate each Vite environment once per file change, including when resumability is disabled. An SSR notification for the same edit now leaves new client preloads intact.
- a5b7716: Fix Vite dev server preloads for projects and imported components with spaces or non-ASCII characters in their paths. Browser-facing module URLs remain encoded.
- 2f42a32: Let Vite apply plain CSS updates in place when all affected stylesheet modules accept the change. Editing an imported stylesheet can now preserve component state. By default, edits to Fict source modules still reload the document.
- 509c300: Keep unused runtime helpers out of Vite production builds. Select the existing fallback for helpers missing from a verified older ESM build. External and unverified runtimes retain the optional imports.
- 035f073: Use the smaller template entry for direct imports of verified HTML components in client application builds. Check the loaded code and runtime again on cache hits. Opaque, rewritten, cyclic and external components keep the general renderer.
- Updated dependencies [1aaa711, 420cd36, 24c45ec, 954d112, b379a68, 1831c4e, 4bde099, 89dd3f8, 8d57dee, 234a8de, 25ecd76, 649aa32, 7967d7f]
  - @fictjs/compiler@0.40.0

## 0.39.0

### Breaking Changes

- Use the 0.39 runtime with the bundled compiler. Strict builds can reject setup snapshots of reactive readers imported from source or from a library with schema 3 metadata. Read the value inside JSX or `$memo`, or use `untrack` for a one-time read.

### Minor Changes

- 02ce1b0: Accept ordinary code under the default `strictGuarantee` and report only code whose output would keep an old value.

  These shapes compile now, because they stay live:
  - Reactive values and closures passed to functions the compiler does not follow: `formatPrice(props.price)`, `save(user)`, `localStorage.setItem(key, theme)`, `subscribe(() => count)`. `FICT-S002`, `FICT-R002` and the escape form of `FICT-R005` are hints with the severity `info`. Proven primitives report nothing, and the Vite plugin passes on which expressions TypeScript knows to be primitive.
  - Native element spreads such as `<input {...rest} />`, reads through dynamic keys, and methods whose built-in name only reads (`text.trim()`, `rows.map(...)`). `FICT-J003`, `FICT-H` and `FICT-M` are hints for them.
  - `$memo` callbacks and derived values that call unknown functions, throw, read `localStorage` or edit containers they create. `FICT-M003` reports visible side effects only.
  - A top-level `if`, `switch`, loop or `try` that only assigns `let` locals. The locals stay live in JSX, closures, `$memo` and `$effect`, and cleanup code reads their current value.
  - Helpers of the same file that are called several times, with plain and with reactive arguments.
  - Other names of a hook result (`const same = cart`) and copies of its members.

  These shapes report an error now, because they show an old or a wrong value:
  - `FICT-R005`: an `$effect`, `$memo` or `$async` callback reads a state only after an `await` or in a deferred callback, or the comparison of `createSelector` reads it.
  - `FICT-R006`: setup keeps the result of code that received a closure over state (`const label = format(() => count)`), or of a function taken from a hook result. Use `$memo(() => ...)`, call it in JSX, or take a snapshot with `untrack`.
  - `FICT-R006`: functions of the same file that store what a closure over state answers, as a cache does, and closures that setup runs after such a function stored them.
  - `FICT-R006`: values and closures that setup stores in an object or a class instance and reads back through a method.
  - `FICT-R006`: callbacks that write state into the items they receive, setup statements that repeat or undo a change when they run again, and objects with a one-time reactive field that are passed on as a whole.
  - `FICT-H002`: a hook result with accessors that is passed on as a whole, as in `<Summary cart={cart} />`. Pass the members, or return a `$store`.
  - `FICT-M`: in-place changes of state that a hook returned.
  - `FICT-M003`: a derived declaration that should start a timer, a connection or a subscription, but never runs, because only cleanup code or an event handler reads it: `const timer = setInterval(tick, delay); onDestroy(() => clearInterval(timer))`. Make the call in `$effect`.

  `warningsAsErrors: true` covers warnings but not hints. Name a code to enforce it: `warningLevels: { 'FICT-S002': 'error' }`.

### Patch Changes

- 9f91375: Record exported functions and hook-returned functions that synchronously read reactive state as `reader` entries in module metadata schema 3 (`exportsV3`), and fail closed with `FICT-R006` when an importing component or hook stores their call result in setup for a reactive consumer instead of reading them inside JSX, `$memo`, `$effect`, or `untrack`.
- 85174d1: Resolve Vite's ESM plugin type correctly in CommonJS TypeScript configurations that use Node16 or Node18 module resolution.
- 59e044b: Fix Vite 7 development and production builds when pnpm installs `@fictjs/runtime` only as a dependency of `fict`. Projects that install the runtime directly still use the application copy.
- 62de24b: Report a failed dependency once at its own source location in Vite 8 builds, including nested imports and parser errors.
- a9ac59a: Let Vite prebundle `@fictjs/testing-library` during development. This fixes missing named exports from CommonJS dependencies such as `aria-query` while keeping the runtime shared with the application.
- 5e3488f: Use the project's optional `@typescript/typescript6` language service when the main TypeScript package lacks the required API. This restores imported type information for diagnostics such as `FICT-R005` in TypeScript 7 projects with the compatibility package installed.
- 8adeaaf: Recover dependency transforms after a failed `vite build --watch` with Rolldown 1.0–1.2. The plugin retries its own stale preloads through the bundler so preceding transforms still run.
- Updated dependencies [02ce1b0, a251fbe, 7a61c53, 2caeef7, fae2343, 747c708, fa5e146, 274f39c, e7c375a, 03291f2, ca4b756, 8c522ce, aaab7a0, 9878fdf, 1047403, 2788e50, d9b67be, 8348636, e5fcf47, 1fc5abe, 0f343f1, c4ea002, 8b51723, adff265, a8acdcb, c15e768, 1f29617, ab61a46, e0512f8, 9f91375, 7379678, abbc6dd, 4c62757, 150a495, be665df, 5affeb3, 1ff9879, 10f9e77, af486ff, 8d6389e, 58798aa, 9a0ccab, 0148eab, c9b8deb, c79a1c1, 23c5c23, 229ddff, 2e667fb, 47bc5a7, 918cc7c, 039874e, 246d70e, 371ad47, 1485978, 3f040f1, 0f030af]
  - @fictjs/compiler@0.39.0

## 0.38.0

### Minor Changes

- fix

### Patch Changes

- Updated dependencies
  - @fictjs/compiler@0.38.0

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

- 90171b0: Accept a JSDoc `@param` type as the declared type of a JavaScript parameter when proving array receivers, so `/** @param {{ items: string[] }} props */ function List({ items }) { return items.map(...) }` in a `.js` or `.jsx` module loaded by the TypeScript project (`allowJs`) can read other props inside the callback without `FICT-R002` or `FICT-R005`. Untyped parameters, `any` and JSDoc tags in TypeScript modules are still not trusted.
- 56487d0: Publish resource metadata in schema 2 alongside a schema 1 asset so older consumers retain reactivity for other exports from the same library.
- 3be4d20: Preserve binding identity across reactive re-exports and distinguish same-origin diamonds from ambiguous stars. Publish origin-aware metadata in schema 2 alongside the compatible schema 1 asset.
- 4ca629e: Report the original dependency in the Vite 8 build error header when Rolldown finds a compiler error while transforming its importer.
- acebdbb: Recognize standard array callback ownership on typed props, destructured parameters, and local type aliases. The Vite integration resolves imported generic prop and resource result types with the consumer's installed TypeScript project.

  Recheck type-only receiver declarations during Vite development and watch builds.

- b12648b: Show compiler advisories in Vite by default with the original source location and suggested fix. Cached transforms replay warnings once per build and custom warning handlers receive the structured diagnostic.
- ab95f6f: Report the original filename and source column for compiler errors discovered while preparing a transitive import.

  Keep the dependency location on the structured build error for Vite HTML and JavaScript entries on Rollup and Rolldown.

- 1d04459: Refresh type-dependent Vite transforms when a dependency generates or recreates a declaration under `node_modules`, including on Linux.
- f7bf5a9: Recheck type-dependent transforms when a declaration file previously missing from a dependency package is created.
- Updated dependencies [9fb596c]
- Updated dependencies [563a97e]
- Updated dependencies [4063371]
- Updated dependencies [b23f7e9]
- Updated dependencies [c2c03c5]
- Updated dependencies [54b9001]
- Updated dependencies [50497ba]
- Updated dependencies [7aecd9f]
- Updated dependencies [b6754b5]
- Updated dependencies [fef77f9]
- Updated dependencies [ddf1bb5]
- Updated dependencies [d3180df]
- Updated dependencies [88b9413]
- Updated dependencies [07523e3]
- Updated dependencies [03e9e1a]
- Updated dependencies [c90b167]
- Updated dependencies [46f4445]
- Updated dependencies [8283e9b]
- Updated dependencies [dd21b83]
- Updated dependencies [3303bdd]
- Updated dependencies [cdb6cb7]
- Updated dependencies [f2c62e4]
- Updated dependencies [0e60ebd]
- Updated dependencies [9d01a7b]
- Updated dependencies [4d6aaba]
- Updated dependencies [f18de0c]
- Updated dependencies [993961e]
- Updated dependencies [1e72312]
- Updated dependencies [3b7d73d]
- Updated dependencies [343e2e0]
- Updated dependencies [4d0c829]
- Updated dependencies [67aa28c]
- Updated dependencies [9c63ee1]
- Updated dependencies [d67cb39]
- Updated dependencies [1b5652b]
- Updated dependencies [a8cd897]
- Updated dependencies [828fa6e]
- Updated dependencies [2e0d601]
- Updated dependencies [6de518c]
- Updated dependencies [1fef9db]
- Updated dependencies [fce60c3]
- Updated dependencies [9f65aa1]
- Updated dependencies [25be030]
- Updated dependencies [1f65cea]
- Updated dependencies [4c0c76a]
- Updated dependencies [70d812a]
- Updated dependencies [f934775]
- Updated dependencies [ea34411]
- Updated dependencies [c3dc023]
- Updated dependencies [163314e]
- Updated dependencies [a0bcd2c]
- Updated dependencies [6934124]
- Updated dependencies [8b915e8]
- Updated dependencies [824b9c1]
- Updated dependencies [a41cbcc]
- Updated dependencies [d0f34e1]
- Updated dependencies [4beda93]
- Updated dependencies [4690388]
- Updated dependencies [a6ade1b]
- Updated dependencies [e02d930]
- Updated dependencies [aa19c4a]
- Updated dependencies [aef88f6]
- Updated dependencies [6d3b3a2]
- Updated dependencies [4df969b]
- Updated dependencies [98904f9]
- Updated dependencies [0126265]
- Updated dependencies [3c3c056]
- Updated dependencies [0138089]
- Updated dependencies [76a937d]
- Updated dependencies [26cd678]
- Updated dependencies [658a760]
- Updated dependencies [6d267b9]
- Updated dependencies [3514069]
- Updated dependencies [2116658]
- Updated dependencies [3f48838]
- Updated dependencies [d181a24]
- Updated dependencies [85a1282]
- Updated dependencies [588f760]
- Updated dependencies [77d9a6b]
- Updated dependencies [33664c7]
- Updated dependencies [043bef9]
- Updated dependencies [0da3983]
- Updated dependencies [d242526]
- Updated dependencies [9e662ba]
- Updated dependencies [3521a27]
- Updated dependencies [2ee5505]
- Updated dependencies [0dd0a22]
- Updated dependencies [60dd1e3]
- Updated dependencies [7e5cefb]
- Updated dependencies [5972192]
- Updated dependencies [8db70e4]
- Updated dependencies [aa39ddf]
- Updated dependencies [501818a]
- Updated dependencies [98b84f4]
- Updated dependencies [c970478]
- Updated dependencies [4acb7ac]
- Updated dependencies [e695ec0]
- Updated dependencies [ade613a]
- Updated dependencies [a2ff989]
- Updated dependencies [20a290c]
- Updated dependencies [d5225ca]
- Updated dependencies [2932042]
- Updated dependencies [937067d]
- Updated dependencies [ad72fe6]
- Updated dependencies [be6e93b]
- Updated dependencies [b68e9a4]
- Updated dependencies [cdb63e1]
- Updated dependencies [f51fe6f]
- Updated dependencies [291b261]
- Updated dependencies [1588001]
- Updated dependencies [f1d5869]
- Updated dependencies [f674da6]
- Updated dependencies [eb8f0d9]
- Updated dependencies [d2d46fe]
- Updated dependencies [f14a5c3]
- Updated dependencies [4f64bef]
- Updated dependencies [7d8f9c7]
- Updated dependencies [0788bed]
- Updated dependencies [f1518dc]
- Updated dependencies [ddd76e9]
- Updated dependencies [4686901]
- Updated dependencies [3358981]
- Updated dependencies [213c13d]
- Updated dependencies [a4d3d8c]
- Updated dependencies [9a7d65e]
- Updated dependencies [bf53ec5]
- Updated dependencies [6c0c1e1]
- Updated dependencies [e39f977]
- Updated dependencies [77af085]
- Updated dependencies [974ac2d]
- Updated dependencies [b674b62]
- Updated dependencies [4024bfa]
- Updated dependencies [9af59f9]
- Updated dependencies [99843dd]
- Updated dependencies [5b7dbed]
- Updated dependencies [2dbb770]
- Updated dependencies [75848ac]
- Updated dependencies [6845c41]
- Updated dependencies [1d22bda]
- Updated dependencies [6004e61]
- Updated dependencies [97f9d3c]
- Updated dependencies [5befe3b]
- Updated dependencies [3eee4cb]
- Updated dependencies [ebfd03a]
- Updated dependencies [a94536f]
- Updated dependencies [afbb925]
- Updated dependencies [dcc8e08]
- Updated dependencies [2587c8a]
- Updated dependencies [069a4b7]
- Updated dependencies [22690e4]
- Updated dependencies [3b87eae]
- Updated dependencies [10f0357]
- Updated dependencies [136404a]
- Updated dependencies [6b37285]
- Updated dependencies [eb8390a]
- Updated dependencies [ea95da6]
- Updated dependencies [12358db]
- Updated dependencies [0e0e07d]
- Updated dependencies [d7e5cdc]
- Updated dependencies [7384bef]
- Updated dependencies [dd7f5a9]
- Updated dependencies [369bc60]
- Updated dependencies [824ef8c]
- Updated dependencies [b00a4f8]
- Updated dependencies [5e4fc18]
- Updated dependencies [e27aa69]
- Updated dependencies [ddc45c4]
- Updated dependencies [2b1110e]
- Updated dependencies [7444917]
- Updated dependencies [40fa20e]
- Updated dependencies [9c0e347]
- Updated dependencies [7862114]
- Updated dependencies [04e7b08]
- Updated dependencies [ba9e485]
- Updated dependencies [204a050]
- Updated dependencies [377850a]
- Updated dependencies [168126e]
- Updated dependencies [92b8a15]
- Updated dependencies [8c054b4]
- Updated dependencies [a8970d6]
- Updated dependencies [2f28a14]
- Updated dependencies [56487d0]
- Updated dependencies [a526fe3]
- Updated dependencies [8339ad5]
- Updated dependencies [c0f2d8d]
- Updated dependencies [3be4d20]
- Updated dependencies [eeed42a]
- Updated dependencies [9cafc8f]
- Updated dependencies [646d127]
- Updated dependencies [ad8ceb1]
- Updated dependencies [8e483c6]
- Updated dependencies [463ed3d]
- Updated dependencies [f556f2d]
- Updated dependencies [d0670d0]
- Updated dependencies [ae12f76]
- Updated dependencies [c432898]
- Updated dependencies [e46e1c1]
- Updated dependencies [3ed0d40]
- Updated dependencies [4402ec5]
- Updated dependencies [dbc1fb3]
- Updated dependencies [9edd52d]
- Updated dependencies [e1ade18]
- Updated dependencies [18d1df8]
- Updated dependencies [db33d3c]
- Updated dependencies [845319b]
- Updated dependencies [880d9db]
- Updated dependencies [6165a04]
- Updated dependencies [0fa6793]
- Updated dependencies [44c0e98]
- Updated dependencies [b1505db]
- Updated dependencies [11a3395]
- Updated dependencies [3c1b27d]
- Updated dependencies [16136a8]
- Updated dependencies [7c207eb]
- Updated dependencies [6f3d186]
- Updated dependencies [346a05a]
- Updated dependencies [cd00963]
- Updated dependencies [65447e5]
- Updated dependencies [ff5268f]
- Updated dependencies [c2c8b29]
- Updated dependencies [f2b48b5]
- Updated dependencies [7e6ae02]
- Updated dependencies [ca2aa5a]
- Updated dependencies [ab2823d]
- Updated dependencies [922ad73]
- Updated dependencies [2850519]
- Updated dependencies [81cdc06]
- Updated dependencies [84a3c75]
- Updated dependencies [89848f3]
- Updated dependencies [b1ba236]
- Updated dependencies [012f354]
- Updated dependencies [47a96ef]
- Updated dependencies [3471d73]
- Updated dependencies [45c09fe]
- Updated dependencies [9e90754]
- Updated dependencies [bdaffa6]
- Updated dependencies [803a82e]
- Updated dependencies [eff089a]
- Updated dependencies [187a44e]
- Updated dependencies [0c5858c]
- Updated dependencies [acebdbb]
- Updated dependencies [b33fa92]
- Updated dependencies [be98ccf]
- Updated dependencies [fd9488a]
- Updated dependencies [f2a79d6]
- Updated dependencies [7dad1bb]
- Updated dependencies [a72fa57]
- Updated dependencies [5b6e2e0]
- Updated dependencies [8a4bc06]
- Updated dependencies [6ab3d1c]
- Updated dependencies [c93dfdd]
- Updated dependencies [ebe66fa]
  - @fictjs/compiler@0.37.0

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
