const production = config => ({
  ...config,
  // Measure the distributed JavaScript. Workspace paths otherwise redirect
  // @fictjs/runtime imports to src and conceal CJS packaging overhead.
  tsconfigRaw: { compilerOptions: {} },
  define: {
    ...config.define,
    __DEV__: 'false',
    'process.env.NODE_ENV': JSON.stringify('production'),
  },
})

export default [
  {
    name: 'Fict package (ESM)',
    path: 'packages/fict/dist/index.js',
    // Distributed ESM measured 32,084 B with reactive rows, forms and strict hydration.
    limit: '32.1 KB',
    modifyEsbuildConfig: production,
  },
  {
    name: 'Fict package (CJS)',
    path: 'packages/fict/dist/index.cjs',
    // Distributed CJS measured 49,355 B with the same runtime and advanced APIs.
    limit: '49.4 KB',
    modifyEsbuildConfig: production,
  },
  {
    name: 'Fict package async memo (ESM)',
    path: 'packages/fict/dist/advanced.js',
    import: '{ createAsyncMemo }',
    // Eager hydration leaves this selective import unchanged at 8,365 B.
    limit: '8.5 KB',
    modifyEsbuildConfig: production,
  },
  {
    name: 'Fict package sync memo (ESM)',
    path: 'packages/fict/dist/index.js',
    import: '{ createMemo }',
    // Eager hydration leaves this selective import unchanged at 4,923 B.
    limit: '5 KB',
    modifyEsbuildConfig: production,
  },
  {
    name: 'Fict package resource (ESM)',
    path: 'packages/fict/dist/plus.js',
    import: '{ resource }',
    // Resource measured 27,682 B with the shared Suspense renderer and reconciler.
    limit: '27.7 KB',
    modifyEsbuildConfig: production,
  },
]
