---
type: guide
title: v1.0 RC Real-World Validation
description: Reproducible v1.0 RC verification results against the Marmelab external admin app, keyed list benchmarks, cross-module reader guarantees, and CSR bundle measurements.
owner: Fict maintainers
status: active
tags: [guide, release, v1-rc, validation, performance]
---

# v1.0 RC Real-World Validation

Before tagging `1.0.0`, Fict turned external real-world feedback — notably Guillaume Pierson's October 22, 2026 Marmelab evaluation ([_"What Fict's Compiler Can't See"_](https://marmelab.com/blog/2026/10/22/what-ficts-compiler-cant-see.html), originally tested on `fict@0.36.0`) and the Reddit `r/javascript` discussion — into a continuous Chromium release gate (`pnpm test:external-admin`).

## What changed since `0.36.0`

Every workaround required to build the pinned Marmelab hash-routed admin (`marmelab/fict-exploration@79e17591`) on `0.36.0` now compiles and passes in Chromium with natural Fict authoring across both DOM-template and VNode modes:

- **Hash router with `$state`:** `let hash = $state(window.location.hash)` updated from a `window.addEventListener('hashchange', ...)` listener with matching cleanup compiles directly without module-level signals or `$store` workarounds.
- **Consistent `resource.read(...)` tracking:** Inline objects (`getList.read({ resource: resource.name })`), named variables, and `reactive(() => ...)` stay reactive whether the `resource` is declared locally, imported, or re-exported.
- **Direct prop reads in `.map()` and dynamic field lookups:** `(resource.listFields || []).map(...)` and `String(data[f.source] ?? '')` compile directly in JSX without hoisting constants or extracting helper functions.
- **Named `ErrorBoundary` fallbacks:** Named fallback functions execute inside a live component render root, rendering async fetch error messages reliably and recovering on navigation.
- **Keyed `$store` & `createSignal` lists:** Updating every 10th row in a 1,000-row DOM table and swapping two rows retains **1,000 / 1,000 DOM nodes**, keeps input focus and unsaved drafts intact, and completes in **0.3 ms median** for nested `$store` writes (down from `2,240 ms` unkeyed rebuilds in `0.36.0`), **1.0 ms** for manual `createSignal`, and **0.9 ms** for `$state` (Chromium 145, Apple M1 Max).

## Cross-module setup snapshots

With schema 3 metadata, the compiler can diagnose `FICT-R006` when a setup variable captures a known reader's result and JSX would keep rendering its initial value. Coverage includes named and default imports, static namespace members, simple synchronous wrappers and reader functions returned by hooks. Package consumers need the library's `fict.exportsV3` mapping for that entry. Dynamic calls and missing metadata may leave a read undetected.

- Read inside JSX, `$memo(() => ...)`, or `$effect(() => ...)` to stay live.
- Wrap in `untrack(() => ...)` when a one-time initial snapshot is intentional.

See [Strict Guarantees & Diagnostics](/guide/strict-guarantees) for details.

## CSR bundle-size measurements

Client-only (`render`) bundles drop eager hydration (`hydration.ts`), SSR marker/form-property reflection (`resumable-host.ts`), and unused async transition lease tracking across both Rollup and Rolldown:

| Build (`Vite 8.1.0 + Rolldown 1.1.3`)    |  Minified | Gzip (decimal) |
| ---------------------------------------- | --------: | -------------: |
| External admin (`original`, default DOM) | 124.23 kB |       42.00 kB |
| External admin (`original`, VNode)       | 101.98 kB |       34.89 kB |
| External admin (`natural`, default DOM)  | 118.43 kB |       40.10 kB |
| External admin (`natural`, VNode)        |  96.58 kB |       33.14 kB |

Individual entry budgets (esbuild + Brotli): `fict` full ESM **33.18 kB**, `{ createMemo }` **3.05 kB**, `{ $store, batch }` **5.58 kB**, `fict/plus` `{ resource }` **10.45 kB**.

We are transparent that the full admin bundle remains larger than Solid or Svelte because Fict ships compiled DOM templates, keyed VNode reconciliation, built-in `resource()` caching/SWR/SSR isolation, graph-based `Suspense`/`ErrorBoundary`, and rollback/cleanup-snapshot guarantees in one default build. Narrowing the dual DOM + VNode footprint further remains active post-RC work.

## Full report and reproduction

Read the complete report in [`docs/v1-rc-real-world-validation.md`](https://github.com/fictjs/fict/blob/main/docs/v1-rc-real-world-validation.md) and [`docs/testing/external-admin.md`](https://github.com/fictjs/fict/blob/main/docs/testing/external-admin.md), or reproduce locally with `pnpm test:external-admin`.
