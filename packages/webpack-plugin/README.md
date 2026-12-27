# @fictjs/webpack-plugin

Webpack 5 integration for the Fict compiler. The plugin and loader cooperate so local hook
metadata is available before importers receive their final transform, including cold builds and
circular module graphs.

Fict 0.31 requires this native integration for Webpack. Version `0.30.1` is the
final release of the retired preset and in-tree TypeScript compiler; neither is
part of the 0.31 package graph.

```js
const { FictWebpackPlugin } = require('@fictjs/webpack-plugin')

module.exports = {
  module: {
    rules: [
      {
        test: /\.[cm]?[jt]sx?$/,
        exclude: /node_modules/,
        use: [{ loader: require.resolve('@fictjs/webpack-plugin/loader') }],
      },
    ],
  },
  plugins: [new FictWebpackPlugin()],
}
```

## Resumability

The Webpack integration currently supports compiler transforms and reactive metadata, but it does
not yet emit split handler chunks, assign public resumable module identities, or generate a
resumability manifest. The loader therefore rejects `resumable: true` and user-provided
`publicModuleId` values instead of emitting source-machine `file://` QRLs that cannot be loaded from
a Webpack deployment. Use `@fictjs/vite-plugin` for resumable builds.

If another Babel transform is needed, place its loader to the left of the Fict loader so it runs
after Fict compilation. That stage must not compile Fict reactivity.

Standard decorators are the exception: the native compiler rejects raw standard decorator syntax
with `FICT-TS-DECORATOR-STANDARD`. Because Webpack executes loaders from right to left, place a
target-compatible decorator loader to the right of the Fict loader so it removes the decorators
first. Legacy TypeScript parameter decorators remain supported by Fict's explicit legacy lowering
path.

Local reactive metadata and importer dependency fingerprints are persisted in Webpack module build
information, so watch rebuilds and filesystem-cache restores keep unchanged importers correct.
For each public package subpath, Webpack prefers `fict.exportsV3` (including readers), then
`fict.exportsV2`, then `fict.exports`. The root can also use `fict.metadata`. Webpack tracks the
manifest and the selected metadata file as dependencies and includes them in the importer
fingerprint. See [Third-party library metadata](https://github.com/fictjs/fict/blob/main/docs/third-party-libraries.md).
For legacy packages without `exports`, entry proof follows Webpack's effective `mainFields`,
`mainFiles`, and `extensions` order and accepts only a uniquely matched file contained by the
package. Active package `aliasFields`, directory targets, and ambiguous public spellings fail
closed when Fict metadata is declared. Active `extensionAlias`, non-default `exportsFields`, custom
description manifests, and malformed export maps also fail closed because they cannot be proven as
the documented package contract; publishing a canonical `package.json` `exports` map is recommended.
Renamed externals can use package metadata only for an unambiguous plain Node target, a CommonJS
module external (`commonjs*` / `node-commonjs`), and one canonical bare package request. The output
must disable `output.module`, use the CommonJS chunk format, and have a static flat `.cjs` entry
filename directly under `output.path`, including every entry filename override. `output.clean` must
also be disabled.
Resolution follows Node `require` semantics from that runtime directory; Webpack aliases, custom
module directories, main fields, resolver plugins, and TypeScript path mappings do not redirect it.
ESM/browser/host-provided externals, global or expression externals, request arrays or property
access, output paths with a symlinked existing ancestor, dynamic, nested, or non-`.cjs` entry
filenames, and non-canonical targets remain authoritatively unresolved. The plugin does not copy or
manage an external package under `output.path`.
Package metadata paths must currently be readable through Node's filesystem APIs. Yarn PnP zip
archives and other virtual filesystems are not yet supported by this integration.
Webpack library metadata publishing remains a separate capability.
