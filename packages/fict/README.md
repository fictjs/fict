# fict

![Node CI](https://github.com/fictjs/fict/workflows/CI/badge.svg)
![npm](https://img.shields.io/npm/v/fict.svg)
![license](https://img.shields.io/npm/l/fict)

> Reactive UI with zero boilerplate.

Fict is a UI library where you write plain JavaScript and the compiler figures out the reactivity.

> Write JavaScript; let the compiler handle signals, derived values, and DOM updates. It’s a new way to think about UI—not a drop-in replacement for React/Vue/Svelte. The promise is less code and lower cognitive load.

```jsx
function Counter() {
  let count = $state(0)
  const doubled = count * 2 // auto-derived, no useMemo needed

  return <button onClick={() => count++}>{doubled}</button>
}
```

**No `useMemo`. No dependency arrays. No `.value`. Just JavaScript.**

## Usage

`$state` and `$effect` are compiler macros. In a Vite project, install the runtime and enable the Fict plugin in `vite.config.ts`.

```bash
npm install fict
npm install --save-dev @fictjs/vite-plugin
```

```ts
import fict from '@fictjs/vite-plugin'
import { defineConfig } from 'vite'

export default defineConfig({ plugins: [fict()] })
```

See [Getting Started](https://github.com/fictjs/fict/blob/main/packages/docs-site/docs/guide/getting-started.md) for the TypeScript settings and a complete counter.

The [December 21 workspace results](https://github.com/fictjs/fict/blob/main/docs/runtime-memory-2026-12-21.md)
cover `388fe8b5`, which ranked second for page memory (**1.13562**) among
five keyed implementations. A fresh run of the archived applications
confirmed the ranking. The table application's JavaScript was
16,229 bytes with Brotli compression. The [package size checks](https://github.com/fictjs/fict/blob/main/docs/runtime-memory-2026-12-21.md#transfer-and-package-size)
measure individual entry points. For the npm release, see the
[published 0.37.0 comparison](https://github.com/fictjs/fict/blob/main/docs/runtime-benchmark.md#fict-0370-from-npm--2026-12-15).

<details>
<summary>Earlier workspace comparison · December 16, 2026</summary>

<!-- runtime-benchmark:start -->

The [keyed benchmark](https://github.com/fictjs/fict/blob/main/docs/runtime-benchmark.md)
compares workspace build `988ff419` with a baseline matching npm 0.37.0.
The workspace table application transferred **27.4 KiB** of HTML and
JavaScript with Brotli compression. The report lists
[package import sizes](https://github.com/fictjs/fict/blob/main/docs/runtime-benchmark.md#javascript-and-package-sizes)
separately.

<!-- runtime-benchmark:end -->

</details>

## Package Surfaces

- `fict`: application-facing API and compiler macros (`$state`, `$effect`).
- `fict/plus`: async resource and lazy component helpers.
- `fict/advanced`: escape hatches for library authors and low-level reactive integration.
- `fict/experimental/loader`: Preview SSR/resume loader entrypoint (no semver
  guarantee; excluded from Core 1.0).
- `fict/internal`: compiler ABI for generated code only; do not import by hand.
