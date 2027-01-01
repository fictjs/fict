# @fictjs/vite-plugin

Official Vite integration for Fict's OXC/Rust compiler.

```bash
npm install fict
npm install --save-dev @fictjs/vite-plugin
```

```ts
import { defineConfig } from 'vite'
import fict from '@fictjs/vite-plugin'

export default defineConfig({
  plugins: [
    fict({
      cache: { persistent: true },
      useTypeScriptProject: true,
      tsconfigPath: './tsconfig.json',
      strictGuarantee: true,
      reactiveScopes: ['renderHook'],
    }),
  ],
})
```

Fict 0.31 is Rust-only. The plugin has no `backend` or `shadow` option and does
not read `FICT_COMPILER_BACKEND`, project Babel configuration, or the retired
`@fictjs/babel-preset`. Native compiler load and transform failures fail the
build. The only legacy recovery boundary is the complete application dependency
set pinned to `0.30.1`.

## Options

Integration defaults:

- `include`: all `.ts`, `.tsx`, `.js`, `.jsx`, `.mjs`, `.cjs`, `.mts`, and
  `.cts` modules;
- declaration files are never transformed;
- `exclude`: `['**/node_modules/**']`;
- `useTypeScriptProject`: `true`;
- `statePreservingHmr` defaults to `false` and is experimental.
- `cache`: enabled in memory; persistent during `vite build` unless disabled;
- `strictGuarantee`: fail closed by default and forced in production;
- `functionSplitting`: enabled for production builds, used only with Preview
  resumability;
- `debug`: disabled; set `debug: true` or `FICT_VITE_PLUGIN_DEBUG=1` for plugin
  diagnostics.

Native lowering options such as `strictReactivity`, `warningLevels`,
`warningsAsErrors`, `fineGrainedDom`, `optimize`, and `reactiveScopes` are
accepted directly. `onWarn` and `explain` adapt structured native diagnostics
for the Vite host. `dev`, `lazyConditional`, and `getterCache` are also honored.
`optimizeLevel` supports the default conservative `'safe'` profile and the
opt-in `'full'` algebraic profile. The compatibility field
`inlineDerivedMemos` defaults to `true`; set it to `false` to preserve eligible
user-named single-use derived memos while retaining compiler-temp inlining.

`publicIdentityNamespace` provides a stable namespace for Preview resumable
output when no named package boundary owns the Vite root. Normal Core builds do
not need it.

Custom Babel or TypeScript transforms may run as separate downstream stages.
They must not compile Fict reactivity, and source maps must be composed by the
host. Standard decorators must instead be lowered before native Fict
compilation: register a target-compatible `enforce: 'pre'` transform before
`fict()` in the Vite plugin list. Raw standard decorator syntax fails with
`FICT-TS-DECORATOR-STANDARD`; legacy TypeScript parameter decorators remain on
Fict's explicit legacy lowering path.

## TypeScript project analysis

Fict compiles TypeScript syntax without a TypeScript language service. With
`useTypeScriptProject` enabled and a `tsconfig.json`, the service can also
identify standard array methods through imported types. Without that evidence,
an array callback that captures reactive state may produce `FICT-R005`. This
matters if you promote that advisory to an error.

The plugin checks the project's `typescript` package first. If it lacks the
language service API, as in TypeScript 7, the plugin also checks for
`@typescript/typescript6`. To use the TypeScript 7 CLI alongside tools that
need the TypeScript 6 API, use
[Microsoft's package aliases](https://devblogs.microsoft.com/typescript/announcing-typescript-7-0/#running-side-by-side-with-typescript-60)
in your application's `package.json`.

```json
{
  "devDependencies": {
    "@typescript/native": "npm:typescript@^7.0.2",
    "typescript": "npm:@typescript/typescript6@^6.0.2"
  }
}
```

The aliases matter for the CLI. Installing `typescript@7` and
`@typescript/typescript6` under their own names can cause npm to link `tsc`
to the compatibility package's TypeScript 6 dependency. The plugin can still
read project types in that installation.

Reinstall dependencies and check that `npx tsc --version` reports 7.x and
`npx tsc6 --version` reports 6.x. Restart Vite after changing the project service.

## Preview resumability

`resumable: true` enables compiler-owned structured handler artifacts that Vite
turns into virtual modules without reparsing generated code. This remains
default-off Preview behavior and is excluded from the Core 1.0 compatibility
promise. See [PREVIEW](https://github.com/fictjs/fict/blob/main/docs/PREVIEW.md) and the
[degradation audit](https://github.com/fictjs/fict/blob/main/docs/preview-degradation-audit.md).

## Consuming pre-bundled hooks

Leave dependency optimization enabled for libraries that publish Fict metadata.
On Vite 7 and 8 the plugin uses the original package entry and the imported
subpath to find the metadata, even when Vite reuses a cached bundle. This keeps
derived values such as `const twice = counter.count() * 2` reactive after a
restart. You can remove `@fictjs/hooks` from `optimizeDeps.exclude` once all
development servers use the updated plugin.

## Library publishing

Use `library: true` when publishing a third-party Fict hook library:

```ts
export default defineConfig({
  build: {
    lib: {
      entry: {
        index: 'src/index.ts',
        hooks: 'src/hooks.ts',
      },
      formats: ['es', 'cjs'],
    },
  },
  plugins: [fict({ library: true })],
})
```

Library mode:

- compiles public entry modules with the native compiler;
- emits versioned `*.fict.meta.json` assets into the build output;
- writes `package.json#fict.metadata` for one public entry or
  `package.json#fict.exports` for multiple entries;
- warns when an entry produces no metadata and fails when a generated asset
  cannot be mapped to a public package entry.

```json
{
  "fict": {
    "exports": {
      ".": "./dist/index.fict.meta.json",
      "./hooks": "./dist/hooks.fict.meta.json"
    }
  }
}
```

Configure output placement or package mutation when another release tool owns
the manifest:

```ts
fict({
  library: {
    metadataDir: 'fict-meta',
    packageJson: false,
  },
})
```

The retired root `fictMetadata` field and unversioned metadata are not consumed
by 0.31. See [Third-party Fict libraries](https://github.com/fictjs/fict/blob/main/docs/third-party-libraries.md).

## Production client bundles

The plugin automatically checks direct named and default imports used in
standalone mounts such as `render(() => <Counter />, host)`. When the local
producer returns an HTML template and both modules use the same runtime,
the compiler can use the smaller template renderer. This also covers simple
unkeyed component returns. Other uses of the export keep their SVG and
MathML behavior.

The plugin checks the loaded module and runtime exports on each build,
including cache hits. External modules, re-exports, unresolved cycles and
changed producer code keep the general renderer. This cross-module
optimization skips development, watch, SSR, library and Preview builds,
as well as builds that provide a custom `resolveModuleMetadata`.

Dynamic children can still require the general renderer. For example, a
child imported from another module can receive a DOM node through its props.
See the [production bundle measurements](https://github.com/fictjs/fict/blob/main/docs/csr-application-size.md)
for the different entry shapes and Vite versions.

## Runtime behavior

- `__DEV__` is defined automatically from the Vite command/mode.
- Editing an existing plain `.css` file imported by a component preserves
  state when Vite can accept every representation of that stylesheet in place.
  CSS Modules, preprocessors, value imports such as `?inline` and `?raw`,
  and file creation or deletion keep the usual dependency invalidation rules.
- Editing a Fict-transformed module reloads the document by default.
- tsconfig changes reset the TypeScript project and transform cache.
- extracted Preview handlers keep compiler-provided source maps and explicit
  imports for captured module bindings.

For operational rollback, restore a complete 0.30.1 lockfile; see the
[compiler rollback runbook](https://github.com/fictjs/fict/blob/main/docs/operations/runbooks/compiler-backend-rollback.md).

## Experimental TSX state preservation

Opt in on the development server with Vite 7.0.6 or later. Earlier Vite 7
releases bypass the request hook that serves the checked revision. The plugin
warns and keeps full reloads on those versions.

```ts
export default defineConfig({
  plugins: [fict({ statePreservingHmr: true })],
})
```

Try a named component in a `.tsx` file. Click the button, then edit the
label or change the increment. Each mounted copy keeps its own count.

```tsx
import { $state } from 'fict'

export function Counter() {
  let count = $state(0)
  return <button onClick={() => count++}>Total {count}</button>
}
```

The plugin checks compiler-generated state slots and the rendered element
structure. A compatible edit remounts the edited leaf with fresh handlers,
memos and effects. Cleanup runs before the next setup. Bind form values to
component state. For an input or textarea in a single DOM root, the client
tries to restore focus and selection when the type, name, ID and value still
match a unique field. It respects focus set by mount hooks. It never copies
the old DOM value, so uncontrolled edits may be lost.

The first version covers named function declarations and capitalized
`const` functions with direct, unconditional local `$state` declarations,
literal scalar initializers and intrinsic JSX. Stateless leaves with plain
parameters that return intrinsic JSX directly can refresh too. For example,
editing `export const Hint = () => <small>Search here</small>` preserves a
form mounted beside it. Call these leaves through JSX. Direct calls outside
render prevent further state preservation for that module.

A file may also contain unchanged view functions and a final
`render(() => <App />, container)`.
Dynamic children must be recognizable as local scalar reads or text
expressions. Forwarding `props.children`, rendering a prop directly as a
child or calling an unknown render callback can introduce another component.
Editing that parent reloads the document.

Expect a full reload for changed slot order, names or initializers, props
parameters, nested components, conditional or keyed trees, custom hooks,
non-scalar state, module side effects, dependency or configuration changes,
and any edit the plugin cannot classify. Keep important drafts backed up.
Production builds, server transforms, library builds and Preview resumability
receive no refresh instrumentation.
