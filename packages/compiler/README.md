# @fictjs/compiler

OXC/Rust compiler facade for Fict. Since Fict 0.31 there is no TypeScript/Babel compiler,
`./legacy` export, or per-file fallback path.

Most applications should use `@fictjs/vite-plugin` or
`@fictjs/webpack-plugin`. Install this package directly only when building a
compiler host:

```bash
npm install @fictjs/compiler
```

## Request API

The package root exposes serializable synchronous and asynchronous APIs:

```ts
import {
  COMPILER_CAPABILITY_MANIFEST,
  COMPILER_CAPABILITY_MANIFEST_DIGEST,
  COMPILER_PROTOCOL_VERSION,
  nativeCompilerInfo,
  scanSync,
  transformSync,
} from '@fictjs/compiler'

const info = nativeCompilerInfo()
if (info.backend !== 'rust') throw new Error('Unexpected compiler binding')
if (
  info.compilerCapabilityManifestDigest !== COMPILER_CAPABILITY_MANIFEST_DIGEST ||
  info.compilerCapabilityPackageVersion !== COMPILER_CAPABILITY_MANIFEST.packageVersion
) {
  throw new Error('Compiler facade and native capabilities do not match')
}

const scan = scanSync({
  protocolVersion: COMPILER_PROTOCOL_VERSION,
  code: source,
  filename: 'src/App.tsx',
})

const result = transformSync({
  protocolVersion: COMPILER_PROTOCOL_VERSION,
  code: source,
  filename: 'src/App.tsx',
  options: {
    strictGuarantee: true,
    sourcemap: true,
  },
  metadata: [],
})
```

The root also exports `transform`, `scan`, `analyzeSync`, and `analyze`. The
facade loads and validates the platform optional package on the first request,
then reuses that binding for the process. A missing or incompatible native
package is a hard error.

Code importing the former Babel plugin, global metadata cache, fingerprint, or
tooling helpers should follow the
[legacy API replacement table](https://github.com/fictjs/fict/blob/main/docs/migration-guide.md#legacy-compiler-api-replacements);
those APIs were removed or relocated rather than silently aliased.

`FICT_COMPILER_NATIVE_PATH` and the lower-level
`@fictjs/compiler/native` loader are for local compiler development and release
verification. Normal consumers must let the facade select one of the eight
published platform packages.

CommonJS output supplies the Node file module's `import.meta.url`, `filename`, and
`dirname`. Use ES module output for `import.meta.resolve` so Node applies ESM export
conditions. Direct access in CommonJS output produces `FICT-CJS-IMPORT-META-RESOLVE`.

## Host boundary

Callbacks, filesystem resolution, and bundler graph objects do not cross the
native boundary. Hosts scan imports, resolve their own graph, and pass a
`ResolvedMetadataInput[]` snapshot on each transform or analyze request.
Diagnostics, source maps, compiler artifacts, stats, and module metadata are
returned as structured data.

Every compile, scan, and analyze request accepts an optional `limits` object.
The native boundary checks source bytes before parsing, the complete request,
input metadata and source maps, HIR nodes before compiler passes, retained
diagnostics, aggregate generated maps, and the complete serialized result.
Semantic AST-node, scope, and symbol ceilings stop a request after the first
frontend analysis and before the second parse and HIR construction.
Defaults and non-disableable hard caps are declared on `RequestLimits` in the
package types; an exceeded limit returns a fail-closed `FICT-REQUEST` result.

Deadlines, cancellation, concurrency limits, queue backpressure, and
per-request process or worker isolation are deliberately host responsibilities.
An online compiler that accepts untrusted source must enforce those controls
outside the native library; `RequestLimits` does not make an in-process service
safe against OOM, abort, or stack exhaustion.

All transform, scan, analyze, and parser-probe entrypoints perform recursive
JavaScript request decoding, compiler work, and result serialization inside a
shared Rust panic boundary. Cyclic inputs, inputs deeper than 128 JSON levels,
and non-JSON N-API values fail before typed request decoding. A contained panic
returns `FICT-I001` and an `internalError` object with an incident ID, last known
stage, compiler/build/source identities, request/source/options hashes, a
sanitized panic category, and an optional backtrace hash. It never includes the
request, source text, panic payload, or backtrace. Hosts should correlate the
incident ID with bounded telemetry and discard all other result fields.

Rust panic containment is crash recovery, not process isolation: it cannot
recover from OOM, an abort, foreign-code termination, or most stack overflows.
Untrusted compilation therefore still requires a disposable worker process,
deadline/cancellation enforcement, memory limits, and queue backpressure.

Compiler timing and counter stats always cross N-API as non-negative JavaScript
`number` safe integers. Values above `Number.MAX_SAFE_INTEGER` saturate at that
maximum instead of becoming `bigint` or losing precision.

`RawSourceMap` accepts only a standard non-indexed Source Map v3. An indexed map
with `sections` is rejected instead of being partially interpreted; a bundler
host must flatten it to one ordinary `sources`/`mappings` map before assigning
it to `inputSourceMap`. For multi-source composition, set `inputSourceMap.file`
to the unique intermediate source that the compiler output should trace.

The native options include:

- `strictGuarantee` (default in official integrations): fail closed when
  reactivity cannot be guaranteed;
- `strictReactivity`, `warningsAsErrors`, and `warningLevels`: diagnostic
  policy; `warningsAsErrors: true` covers warnings, while diagnostics with the
  severity `info` are hints that only become errors when a list or
  `warningLevels` names their code;
- `dev`: attach authored source labels to signal, memo, and effect DevTools
  registrations;
- `lazyConditional`: lower supported reactive control-flow returns through
  runtime branch bindings; `false` preserves authored control flow but removes
  that re-execution capability, so reactive branch returns report `FICT-R006`
  and fail closed unless a non-production build explicitly opts out of
  `strictGuarantee`;
- `getterCache`: cache repeated signal/accessor reads inside safe synchronous
  callbacks; `false` emits every read directly;
- `fineGrainedDom` and `optimize`: lowering controls;
- `optimizeLevel`: keep authored expressions in the conservative `'safe'`
  profile (default), or opt into `'full'` constant propagation and legacy
  algebraic identities;
- `reactiveScopes`: names whose first callback is a compiler-recognized
  reactive scope;
- `typescript`: serializable OXC TypeScript lowering controls;
- `preview`: default-off resumability controls that are not part of the Core
  1.0 promise.

`inlineDerivedMemos` defaults to `true`. Set it to `false` to preserve eligible
user-named single-use derived memos. Compiler-generated `__*` temporaries may
still be inlined, and user-named values in hooks remain memoized in both modes.

`COMPILER_CAPABILITY_MANIFEST` is deliberately scoped to
`certified-behavior-variant-options`. It records only the five option families
whose non-default behavior is covered by the reviewed compatibility audits:
`dev`, `lazyConditional`, `getterCache`, `optimizeLevel`, and
`inlineDerivedMemos`. It is not an exhaustive schema for
`NativeCompilerOptions`; options such as `sourcemap`, diagnostic policy,
`reactiveScopes`, `typescript`, and `preview` remain supported through the
request API even though they are absent from this certification manifest.

Production integrations force fail-closed guarantees. Use relaxed options only
in non-production migration experiments.

## Package metadata

Bundlers that own package resolution import the Node-only graph services from
`@fictjs/compiler/graph-host`:

```ts
import {
  parseModuleReactiveMetadata,
  resolvePackageModuleMetadata,
} from '@fictjs/compiler/graph-host'
```

The graph host reads versioned metadata under `package.json#fict`. For each public subpath
it prefers `exportsV3`, then `exportsV2`, then `exports` or the root `metadata` field.
Schema 2 records resources and re-export origins so two paths through a barrel can resolve
to the same binding. Schema 3 adds `reader` entries. They let the compiler diagnose a
setup snapshot of a known synchronous reader with `FICT-R006`. This includes a static
member such as `dict.read()` when the library exports `const dict = { read }` and the
compiler can prove the property still holds that reader. The compiler records the
member under `namespaces.dict.exports.read`. Rebuild the library to include the fact.
Older metadata, property replacement and dynamic dispatch can leave a read unknown.
Unversioned payloads, unknown schema fields, paths outside the package, and the
retired root `fictMetadata` declaration fail closed. It does not read or write
source-adjacent Babel sidecars or `.fict-cache/metadata`.

Direct hosts own scan, resolution, fingerprints, and invalidation, then pass a
`ResolvedMetadataInput[]` snapshot in `CompileRequest.metadata`. The compiler
does not expose the former process-global `setModuleMetadata`,
`clearModuleMetadata`, or `invalidateModuleMetadata` state.

The [executable custom host recipe](https://github.com/fictjs/fict/blob/main/docs/custom-compiler-host.md) covers
production policy, virtual/package resolution, missing declarations, changed
metadata, and rejecting provisional graph output. `opaque` is an explicit ordinary
JavaScript boundary; it cannot stand in for unavailable Fict hook metadata. Raw
native hosts can use the exported `applyCompileRequestEnvironmentPolicy` and
`applyAnalyzeRequestEnvironmentPolicy` helpers; public facade calls already apply
the process policy on every request.

See [Third-party Fict libraries](https://github.com/fictjs/fict/blob/main/docs/third-party-libraries.md) for the
publishing contract.

## Operational recovery

`0.30.1` is the final release containing `@fictjs/compiler/legacy` and
`@fictjs/babel-preset`. In 0.31, recovery means restoring the complete 0.30.1
application dependency set, generated output, metadata, and caches. Mixing
legacy output with the 0.31 compiler/runtime graph is unsupported.

Platform support is defined by
[ADR-0002](https://github.com/fictjs/fict/blob/main/docs/adr/0002-native-compiler-support-matrix.md). The final
migration sequence is documented in the
[migration guide](https://github.com/fictjs/fict/blob/main/docs/migration-guide.md).
