# Metadata Packaging Architecture

This note defines where Fict reactive metadata should be generated, packaged, and published for third-party hook libraries.

For an executable consumer integration, see [Custom compiler hosts](./custom-compiler-host.md).
It distinguishes package declaration failures from an explicitly opaque JavaScript
dependency and verifies metadata changes against the real native compiler.

## Decision

Fict metadata should be split across two responsibilities:

1. **The compiler generates metadata.**
2. **Build/publish integrations package and declare metadata.**

The compiler should not become the only place that understands npm package entrypoints, bundler output layouts, or `package.json` publishing rules.

## Why not put everything in the compiler?

The compiler understands source semantics:

- which exports are reactive accessors;
- which `useXxx` hooks return signals or memos;
- whether a return shape is direct, object-based, or array-based;
- how to serialize that information as `ModuleReactiveMetadata`.

But the compiler does not naturally know package publishing concerns:

- whether the public entry is `.`, `./hooks`, `./server`, or another subpath;
- where the final ESM and CJS files are emitted;
- whether the bundler preserves modules or merges source files;
- how `package.json#exports` maps source modules to public entrypoints;
- whether the package publishes `dist` only or includes source files;
- whether `npm pack` includes generated metadata files.

Those are bundler and package-manager responsibilities. Encoding all of them in the compiler would make the compiler less portable and harder to use outside a specific build tool.

## Layered model

### 1. Compiler layer

The compiler owns the metadata format and source analysis.

Responsibilities:

- infer module metadata while compiling source;
- return versioned module metadata with each native transform result;
- accept a serializable, bundler-owned metadata snapshot with each request;
- keep metadata generation independent of Vite, Rollup, Webpack, tsdown, or esbuild;
- expose a Node graph host that fails closed for malformed package metadata.

The compiler does not read or write source-adjacent metadata sidecars. Graph
state, package resolution, persistence, and cache invalidation belong to the
integration host.

The compiler should answer: **"What reactive API does this module expose?"**

It should not answer: **"How should this npm package publish every entrypoint?"**

### 2. Library build helper layer

Fict provides the official library build integration through
`@fictjs/vite-plugin` library mode.

Responsibilities:

- compile the library source with Fict;
- collect generated metadata files or in-memory metadata;
- map metadata to public package entrypoints;
- write `dist/*.fict.meta.json` files;
- update or validate `package.json#fict.metadata` and `package.json#fict.exports`;
- ensure metadata files are included in the published package;
- report clear errors when a public hook export lacks metadata.

This layer should answer: **"How do I publish this library so consumers can recover Fict reactivity?"**

### 3. Bundler adapter layer

Specific bundlers can provide convenience integrations on top of the shared library helper.

Examples:

```ts
// vite.config.ts
import fict from '@fictjs/vite-plugin'

export default {
  plugins: [
    fict({
      library: true,
    }),
  ],
}
```

Equivalent adapters can exist for Rollup, Webpack, tsdown, esbuild, or unbuild. They should all emit the same package metadata ABI.

## Package ABI

Published packages should declare metadata in `package.json`.

Single-entry package:

```json
{
  "name": "fict-counter-lib",
  "exports": {
    ".": {
      "import": "./dist/index.js",
      "require": "./dist/index.cjs"
    }
  },
  "fict": {
    "metadata": "./dist/index.fict.meta.json"
  }
}
```

Multi-entry package:

```json
{
  "name": "fict-counter-lib",
  "exports": {
    ".": {
      "import": "./dist/index.js",
      "require": "./dist/index.cjs"
    },
    "./hooks": {
      "import": "./dist/hooks.js",
      "require": "./dist/hooks.cjs"
    }
  },
  "fict": {
    "exports": {
      ".": "./dist/index.fict.meta.json",
      "./hooks": "./dist/hooks.fict.meta.json"
    }
  }
}
```

The metadata file itself uses the compiler-owned `ModuleReactiveMetadata` shape:

```json
{
  "version": 1,
  "exports": {},
  "hooks": {
    "useCounter": {
      "directAccessor": "signal"
    },
    "useCounterObject": {
      "objectProps": {
        "count": "signal",
        "doubled": "memo"
      }
    }
  }
}
```

`version: 1` is the original package metadata ABI; schema 2 adds `resource` and
`origins` (`exportsV2`), and schema 3 adds `reader` (`exportsV3`) for exported
functions and hook-returned functions that synchronously read reactive state so
importing modules fail closed with `FICT-R006` instead of silently freezing
setup snapshots. A version is required; unknown versions or export kinds are
rejected. Explicit async declarations add `async` (resolved-value surface) and
`asyncAccessor` (manual callable object) kinds. A publisher and consumer need
compatible readers for these kinds; they must not be relabeled as `memo`. See
[async declarations](./async-declarations.md) for the call and alias contract.
The packed Vite library smoke test exercises these metadata kinds.

## Desired author experience

Library authors should not hand-write metadata JSON for normal cases. The intended future workflow is:

1. author hooks in Fict source;
2. optionally annotate complex APIs with `@fictReturn`;
3. run an official Fict library build command or plugin mode;
4. publish the generated package.

For example:

```bash
fict build-lib
```

or:

```ts
fict({ library: true })
```

The integration generates metadata files and package declarations automatically.

## Current status

The compiler can generate and consume module metadata, and consumers can resolve package-level metadata declared through `package.json#fict`.

The Vite plugin now provides a library publishing mode:

- `fict({ library: true })` expands source transforms to `.ts`, `.tsx`, `.js`, and `.jsx`;
- entry chunk metadata is emitted as `*.fict.meta.json` build assets;
- root package declarations are updated as `fict.metadata` for single-entry packages or `fict.exports` for multi-entry packages;
- package mapping is inferred from existing `exports`, `module`, and `main` fields;
- missing entry metadata is reported during bundle generation, and metadata assets that cannot be mapped to public package entries fail package declaration writing instead of publishing an incomplete contract.

What is still future work:

- first-class standalone library build command;
- bundler-specific adapters for Webpack/tsdown/esbuild beyond the current Vite/Rollup integration;
- standalone pack-time validation for release pipelines that do not use the Vite/Rollup library publishing mode.

## Summary

Metadata generation belongs in the compiler. Metadata packaging belongs in official library build tooling and bundler adapters.

This keeps the compiler small and portable while allowing third-party Fict hook libraries built with the Vite/Rollup integration to publish package metadata without hand-writing metadata files or package declarations.
