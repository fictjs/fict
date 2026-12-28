# Tooling Runtime Matrix

This matrix is the release gate for Fict build-tool integration outside the core
compiler/runtime packages.

## Required Checks

Run the local tooling matrix before calling the supported tooling surface
production-ready:

```sh
pnpm test:bundlers
pnpm --dir packages/vite-plugin test
```

The command set covers:

- Vite plugin transform, cache, function-splitting, sourcemap, and metadata behavior.
- Webpack example build (`examples/counter-webpack`).
- Basic Vite example build (`examples/counter-basic`).
- Real app workflow build (`examples/real-apps`).
- SSR document build (`examples/ssr-basic`).
- SSR streaming build (`examples/ssr-streaming`).

## Bundler Matrix

| Tooling path        | Required coverage                                          | Status         |
| ------------------- | ---------------------------------------------------------- | -------------- |
| Vite dev server     | Plugin transform tests and explicit HMR contract below     | Required       |
| Vite production app | Plugin tests plus counter and real-app example builds      | Required       |
| Vite library mode   | Metadata emission, package declaration, and fingerprinting | Required       |
| Vite SSR app        | Basic and streaming SSR example builds                     | Required       |
| Webpack app example | `examples/counter-webpack` production build                | Required       |
| Other bundlers      | Build a host around the serializable native request API    | Not guaranteed |

## HMR Contract

The v1.0 default remains a full reload for transformed `.tsx` and `.jsx` modules.

1. `tsconfig` changes reset the TypeScript project and transform cache.
2. Fict source changes normally send a full reload through the environment's hot channel.
3. Vite handles self-accepting plain CSS and unrelated files.

The [experimental TSX option](../packages/vite-plugin/README.md#experimental-tsx-state-preservation)
allows a compatible client leaf to self-accept on Vite 7.0.6 or later after
the new transform passes the signature check. Earlier Vite 7 versions retain
full reloads. The plugin compares module metadata, component and slot
identity, initializers, setup order and JSX structure. It recreates effects and
restores only scalar values. A changed signature or missing proof reloads the
document. Run `pnpm test:vite:state-hmr:e2e` for the browser contract and
`pnpm test:csr-size` for production bundle equality with the option on and off.

## Function-Splitting and Sourcemap Contract

Function splitting must preserve sourcemaps for the main transformed module and
must emit stable virtual modules for extracted handlers. Release candidates must
keep the Vite plugin function-splitting tests green before claiming support.

Extracted handler modules are self-contained for Fict runtime helper imports.
They are not guaranteed to be independent of the source module when the handler
references module-local dependencies. In that case the source module re-exports
the dependency under a generated private `__fict_dep_` name and the virtual
handler imports it, which preserves correctness while reducing split granularity
for that handler.

## Strict CSP and Trusted Types Contract

Fict SSR does not require `innerHTML` or `eval` in its streaming patch runtime.
For deployments enforcing strict CSP or `require-trusted-types-for 'script'`, use
external observer mode instead of inline patch scripts:

```ts
renderToStream(() => <App />, {
  mode: 'shell',
  streamRuntime: 'external',
  streamRuntimeSrc: '/assets/fict-stream-runtime.js',
  streamPatchMode: 'observer',
})
```

Snapshot payloads use non-executable `application/json` script tags. For a
nonce-free strict-CSP route that explicitly enables Preview snapshots, select
`snapshotTarget: 'container'` or `'body'`. Incremental head placement needs a
small inline mover that assigns JSON through `textContent`; external runtime
mode rejects it unless `scriptNonce` is non-empty. If a host application wraps
HTML delivery in a Trusted Types policy, the policy should cover the complete
server-rendered HTML document; Fict does not currently create or require a
browser-side Trusted Types policy of its own.

## Release Gates

Before claiming v1.0 tooling readiness:

1. Run `pnpm test:bundlers`.
2. Run `pnpm --dir packages/vite-plugin test`.
3. Check default full reloads and run `pnpm test:vite:state-hmr:e2e` for the opt-in path.
4. Verify strict CSP routes use `streamRuntime: 'external'` when inline scripts
   are disallowed.
5. Verify nonce-free strict-CSP routes that enable snapshots do not select
   `snapshotTarget: 'head'`.
