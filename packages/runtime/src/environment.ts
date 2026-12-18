// Keep this module dependency-free and import it before runtime setup.
// This lets bundlers fold the flag before any observable module work.
// NODE_ENV is the fallback for unbundled ESM and CommonJS consumers.
export const isDev =
  typeof __DEV__ !== 'undefined'
    ? __DEV__
    : typeof process !== 'undefined' && process.env?.NODE_ENV !== 'production'
