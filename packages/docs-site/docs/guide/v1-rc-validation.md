---
type: guide
title: v1.0 RC Real-World Validation
description: Local results for v1.0 release preparation against the Marmelab external admin app, keyed list benchmarks, cross-module reader diagnostics, and CSR bundle measurements.
owner: Fict maintainers
status: active
tags: [guide, release, v1-rc, validation, performance]
---

# v1.0 RC Real-World Validation

We reproduced cases from [Guillaume Pierson's evaluation of Fict 0.36.0](https://marmelab.com/blog/2026/10/22/what-ficts-compiler-cant-see.html) in the Chromium release check. These results use **locally packed workspace packages at `7ae1f402`** with `0.38.0` manifests. Published `1.0.0-rc.*` packages still need separate validation.

## What changed since `0.36.0`

The [pinned Marmelab admin](https://github.com/marmelab/fict-exploration/tree/79e1759168c0c3337972628805d987ad6958e3ce/admin) and the direct-authoring variant passed all eight combinations of source, DOM or VNode output and development or production mode.

- A hash-change listener with matching cleanup can update component `$state` directly.
- Resource reads track inline arguments, named variables and `reactive(() => ...)` across the local and imported declarations under test.
- Row callbacks read props directly. JSX can use a computed field such as `String(data[f.source] ?? '')`.
- A named `ErrorBoundary` fallback displays the 404 error and recovers on navigation.
- In a separate DOM list check, updates and swaps preserved all 1,000 nodes, focus and unsaved edits with `$store`, `createSignal` and `$state`.

## Cross-module setup snapshots

With schema 3 metadata, the compiler can diagnose `FICT-R006` when a setup variable captures a known reader's result and JSX would keep rendering its initial value. Coverage includes named and default imports, static namespace members, simple synchronous wrappers and reader functions returned by hooks. Package consumers need the library's `fict.exportsV3` mapping for that entry. Dynamic calls and missing metadata may leave a read undetected.

- Read inside JSX, `$memo(() => ...)`, or `$effect(() => ...)` to stay live.
- Wrap in `untrack(() => ...)` when a one-time initial snapshot is intentional.

See [Strict Guarantees & Diagnostics](./strict-guarantees.md) for details.

## CSR bundle-size measurements

The production builds at `7ae1f402` used Vite 8.1.0 and Rolldown 1.1.3. Totals include every emitted JavaScript file, gzipped individually.

| Admin and output        | Minified bytes | Gzip bytes |
| ----------------------- | -------------: | ---------: |
| `original`, default DOM |        124,733 |     42,156 |
| `original`, VNode       |        102,478 |     35,029 |
| `natural`, default DOM  |        118,931 |     40,235 |
| `natural`, VNode        |         97,070 |     33,270 |

The gzip totals fell by 1,802–2,113 bytes relative to the same builds at `77984aac`. Separately, `pnpm size` measured the full `fict` ESM entry at 33,301 bytes with esbuild and Brotli, within its 33,400-byte budget.

## Full report and reproduction

Read the complete report in [`docs/v1-rc-real-world-validation.md`](https://github.com/fictjs/fict/blob/main/docs/v1-rc-real-world-validation.md) and [`docs/testing/external-admin.md`](https://github.com/fictjs/fict/blob/main/docs/testing/external-admin.md), or reproduce locally with `pnpm test:external-admin`.
