---
type: guide
title: Tooling & ESLint
description: Configure ESLint 9+ flat config, Vite, Webpack, TypeScript, and DevTools for Fict projects.
owner: Fict maintainers
status: active
tags: [guide, eslint, tooling, vite, webpack, devtools]
---

# Tooling & ESLint

## ESLint 9+ (Flat Config)

Install `@fictjs/eslint-plugin` to mirror compiler diagnostics directly in your editor:

```bash
npm install --save-dev eslint @fictjs/eslint-plugin
```

Add `fict.configs.recommended` to `eslint.config.js`:

```js
import fict from '@fictjs/eslint-plugin'

export default [
  fict.configs.recommended,
  {
    rules: {
      // Optional rule overrides
      'fict/no-inline-functions': 'off',
    },
  },
]
```

The recommended flat config registers the `fict` plugin, enables JSX parsing, and turns on Fict's core rules (`no-state-in-loop`, `no-state-outside-component`, `no-state-destructure-write`, `no-nested-components`, `require-list-key`, `no-direct-mutation`, `no-empty-effect`, `no-memo-side-effects`, `require-component-return`, and prop-spread guards).

## Bundler integrations

- **Vite (recommended):** `@fictjs/vite-plugin` — supports Vite 6/7/8, TypeScript project type facts, library metadata publishing (`library: true`), and strict production guarantees.
- **Webpack:** `@fictjs/webpack-plugin` — native Rust compiler loader with persistent metadata cache support.
- **Native compiler platform support:** `@fictjs/compiler` ships prebuilt native N-API binaries for macOS (`arm64`, `x64`), Linux (`x64`/`arm64` glibc & musl), and Windows (`x64`, `arm64`). Because WebContainers-based browser sandboxes do not execute native N-API addons, run Fict projects locally with Node.js 22.18+ or 24+.

## DevTools

Fict DevTools (Vite overlay plugin + browser extension) is currently maintained as a repository-built package (`packages/devtools`) and is not yet published as an npm package. See [DevTools documentation](https://github.com/fictjs/fict/tree/main/packages/devtools) for building and attaching it locally.
