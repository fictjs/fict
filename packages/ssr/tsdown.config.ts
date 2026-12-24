import { defineConfig } from 'tsdown'

import { packageOutExtensions } from '../../scripts/tsdown-presets.mjs'

export default defineConfig({
  entry: [
    'src/index.ts',
    'src/index.node.ts',
    'src/experimental.ts',
    'src/experimental.node.ts',
    'src/stream-runtime.ts',
  ],
  format: ['cjs', 'esm'],
  dts: true,
  clean: true,
  outExtensions: packageOutExtensions,
  outputOptions(options, format) {
    if (format !== 'es') return
    // Resolve the optional canvas peer inside linkedom's try/catch. A static
    // node:module import would prevent loading the shared chunk on the edge.
    return {
      ...options,
      polyfillRequire: false,
      intro: chunk =>
        chunk.moduleIds.some(id => /[/\\]linkedom[/\\]commonjs[/\\]canvas\.cjs$/.test(id))
          ? "const require = id => globalThis.process.getBuiltinModule('module').createRequire(import.meta.url)(id);"
          : '',
    }
  },
  inputOptions(options, format) {
    if (format !== 'cjs') return
    return {
      ...options,
      transform: {
        ...options.transform,
        define: {
          ...options.transform?.define,
          __FICT_NODE_REQUIRE__: 'require',
        },
      },
    }
  },
  // linkedom 0.18.15 still depends on htmlparser2 10. Consumers do not
  // inherit workspace overrides. Inline only linkedom and let the package
  // manifest select the parser and selector dependencies for every format.
  deps: {
    neverBundle: ['@fictjs/runtime', /^@fictjs\/runtime\//, 'canvas'],
    onlyBundle: ['linkedom'],
  },
  copy: [{ from: 'node_modules/linkedom/LICENSE', rename: 'LICENSE.linkedom' }],
})
