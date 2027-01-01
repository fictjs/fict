# @fictjs/webpack-plugin

## 0.40.1

### Patch Changes

- Use the 0.40.1 compiler with existing Webpack configurations.

- Updated dependencies
  - @fictjs/compiler@0.40.1

## 0.40.0

### Breaking Changes

- Strict builds can now report `FICT-R006` when a setup value captures a reactive read through a static object member or a forwarding module. Read the value in JSX or `$memo` to keep it live. Use `untrack` for an intentional snapshot.

### Minor Changes

- Use the 0.40 compiler to read static member metadata from libraries and their forwarding modules. Existing Webpack configuration still applies.

### Patch Changes

- Updated dependencies [1aaa711, 420cd36, 24c45ec, 954d112, b379a68, 1831c4e, 4bde099, 89dd3f8, 8d57dee, 234a8de, 25ecd76, 649aa32, 7967d7f]
  - @fictjs/compiler@0.40.0

## 0.39.0

### Breaking Changes

- Use the 0.39 runtime with the bundled compiler. Webpack now reads versioned package metadata, so strict builds can report `FICT-R006` for stale reader snapshots. Read live values inside JSX or `$memo` and use `untrack` for explicit snapshots.

### Minor Changes

- Read versioned metadata for each package export with the 0.39 compiler. Webpack now checks setup snapshots of known reactive readers in libraries that publish `fict.exportsV3` and tracks metadata changes in watch mode and the filesystem cache.

### Patch Changes

- fa2edab: Preserve optional access to imported runtime state in Webpack 5.61–5.70. This prevents client startup and hydration from throwing when the optional SSR host is absent.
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

- 91410b4: Require a shared 0.37 runtime for SSR and the router. Both expose the
  application runtime as a peer and accept standalone runtime consumers. The webpack
  adapter uses the 0.37 compiler. The testing library retains its existing supported range
  and also accepts Core 1 candidates. The application and its companions select the same
  runtime when multiple compatible candidates are available.

### Patch Changes

- 56487d0: Publish resource metadata in schema 2 alongside a schema 1 asset so older consumers retain reactivity for other exports from the same library.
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
