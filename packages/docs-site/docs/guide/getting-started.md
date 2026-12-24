---
type: feature-spec
title: Getting started
description: Install Fict with Vite and build a compiler-backed counter.
owner: NEEDS_OWNER
status: proposed
tags: [guide, vite, setup]
---

# Getting Started

This guide builds a counter from an empty directory with Node.js 24 and npm. The Vite plugin compiles Fict macros before they reach the browser.

The [versions guide](./versions) identifies the source and package versions for these examples.

## Install

Start in an empty project directory. Skip the initialization commands if your Vite project already has a `package.json` with `"type": "module"`.

```bash
npm init -y
npm pkg set type=module
```

Install the runtime and development tools. Vite's configuration uses Node types, so match `@types/node` to the Node.js major version used for the build.

```bash
npm install fict
npm install --save-dev vite typescript @types/node@24 @fictjs/vite-plugin
```

The same packages can be installed with pnpm, Yarn, or Bun.

## Configure Vite

Create `vite.config.ts`:

```ts
import { defineConfig } from 'vite'
import fict from '@fictjs/vite-plugin'

export default defineConfig({
  plugins: [fict()],
})
```

Production builds enable Fict's strict reactivity guarantees. The default development configuration is strict as well, so unsupported reactive boundaries fail with an actionable diagnostic instead of producing stale UI.

## Configure TypeScript

Set Fict as the JSX runtime in `tsconfig.json`:

```json
{
  "compilerOptions": {
    "target": "ES2022",
    "jsx": "preserve",
    "jsxImportSource": "fict",
    "module": "ESNext",
    "moduleResolution": "Bundler",
    "noEmit": true,
    "strict": true,
    "types": ["vite/client"]
  }
}
```

## Add the application

Create `index.html` in the project root.

```html
<!doctype html>
<meta charset="utf-8" />
<title>Fict counter</title>
<div id="app"></div>
<script type="module" src="/src/main.tsx"></script>
```

Then create `src/main.tsx`:

```tsx
import { $state, render } from 'fict'

function Counter() {
  let count = $state(0)
  const doubled = count * 2

  return (
    <main>
      <h1>Fict counter</h1>
      <button onClick={() => count--}>−</button>
      <output>{count}</output>
      <button onClick={() => count++}>+</button>
      <p>Doubled: {doubled}</p>
    </main>
  )
}

const app = document.getElementById('app')
if (!app) throw new Error('Missing #app container')

const unmount = render(() => <Counter />, app)

if (import.meta.hot) {
  import.meta.hot.dispose(unmount)
}
```

`render` replaces the container contents and returns an unmount function. Unmounting disposes component effects and lifecycle callbacks before clearing the container.

## Run and build

Start the development server with `npx vite`. Click **+** and **−** to change the count and its doubled value. Fict updates the bindings that read those values without running the component function again.

Stop the server with Ctrl+C. Check the project types and build the production files in `dist/`.

```bash
npx tsc --noEmit
npx vite build
```

## Common setup failures

- **“macro reached runtime” diagnostic:** the file did not pass through `@fictjs/vite-plugin`; confirm the plugin is in `vite.config.ts` and the file is not excluded.
- **Missing JSX types:** confirm `jsxImportSource` is `fict` and the file extension is `.tsx` or `.jsx`.
- **Module-level `$state` diagnostic:** move `$state` into a component or a top-level `useX` helper, or use `$store`/`createSignal` for shared module state.

Next, read [component state](/guide/state) and [automatic derived values](/guide/derived).

## Verification

- Source of truth: `packages/vite-plugin/src/index.ts`, `packages/fict/src/index.ts`, and `packages/runtime/src/dom.ts`.
- Reference application: `examples/counter-basic`.
- Repository check after building the packages: `pnpm test:package-tarballs && pnpm --filter fict-docs-site build`.
