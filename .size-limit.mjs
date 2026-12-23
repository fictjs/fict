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
    // Distributed ESM measured 32,608 B with hydration of error boundaries that failed.
    limit: '32.7 KB',
    modifyEsbuildConfig: production,
  },
  {
    name: 'Fict package (CJS)',
    path: 'packages/fict/dist/index.cjs',
    // Keep the SSR snapshot codecs and resume reconciliation out of the public entry.
    limit: '43 KB',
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
    name: 'Fict package store and batching (ESM)',
    path: 'packages/fict/dist/index.js',
    import: '{ $store, batch }',
    // State-only applications must be able to drop the DOM renderer.
    limit: '8 KB',
    modifyEsbuildConfig: production,
  },
  {
    name: 'Fict package resource (ESM)',
    path: 'packages/fict/dist/plus.js',
    import: '{ resource }',
    // Keep resource independent of the DOM renderer and reconciler.
    limit: '12 KB',
    modifyEsbuildConfig: production,
  },
]
