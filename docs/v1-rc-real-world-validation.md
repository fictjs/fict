---
type: report
title: v1.0 RC real-world validation and response to external feedback
description: Local results for v1.0 release preparation against the Marmelab admin evaluation, keyed list benchmarks, cross-module reader diagnostics, CSR bundle audit, and RC soak criteria.
owner: Fict maintainers
status: active
tags: [release, v1-rc, validation, reactivity, performance, bundle-size]
---

# v1.0 RC Real-World Validation

We turned cases from [Guillaume Pierson's evaluation of Fict 0.36.0](https://marmelab.com/blog/2026/10/22/what-ficts-compiler-cant-see.html) into a release check. The [admin source](https://github.com/marmelab/fict-exploration/tree/79e1759168c0c3337972628805d987ad6958e3ce/admin) is pinned at `79e17591`.

We tested **locally packed workspace packages at `7ae1f402`** with version `0.38.0` in their manifests. The native compiler reported the same Git revision. Validation of published `1.0.0-rc.*` packages and downstream applications is still required.

---

## 1. Admin application checks

`pnpm test:external-admin` installs the local `fict`, runtime, compiler, Vite plugin and host native addon tarballs into a clean consumer using Vite 8.1.0, Rolldown 1.1.3 and TypeScript 6.0.3. The original application and the [direct-authoring variant](../scripts/lib/external-admin-source.mjs) (`natural`) both passed on Chromium 145 with DOM and VNode output, in development and production. The report in `test-results/external-admin.json` includes revisions, tarball digests, request traces and browser results.

| `0.36.0` friction reported by Marmelab                                                                                                                                       | Result at `7ae1f402`                                                                                                                                        | Automated proof                                                                                 |
| ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------- |
| Hash router with `let hash = $state(window.location.hash)` + `window.addEventListener('hashchange', ...)` failed with `FICT-R005`                                            | **Fixed.** Event listeners with matching cleanup can write component `$state` directly.                                                                     | `pnpm test:external-admin` (`natural`), `scripts/native-compiler-admin-contracts.test.mjs`      |
| `getList.read({ resource: resource.name })` failed with `FICT-R002`. Moving `resource()` into the same file vs another file changed whether a named argument stayed reactive | **Fixed.** Inline objects, named variables, and `reactive(() => ...)` track consistently across local, imported, and re-exported `resource()` declarations. | `pnpm test:external-admin` (`natural`), `scripts/native-compiler-resource-regressions.test.mjs` |
| Reading `resource.listFields`, `resource.name`, or `resource.showFields` directly inside `.map()` failed and required hoisting into local `const` copies                     | **Fixed.** Direct prop reads inside `.map()` callbacks work naturally using TypeScript array type facts.                                                    | `pnpm test:external-admin` (`natural`)                                                          |
| Dynamic record lookup `data[field.source]` in JSX failed with `FICT-H` and required extracting a helper function                                                             | **Fixed.** `String(data[f.source] ?? "")` compiles and updates reactively when either `data` or `f.source` changes.                                         | `pnpm test:external-admin` (`natural`)                                                          |
| Named `ErrorBoundary` fallback `function ErrorFallback(err)` produced an empty `<div class="error"></div>` or threw `Invalid hook call` on async fetch errors                | **Fixed.** `ErrorBoundary` invokes fallbacks inside a live component render root. Async 404 errors display their message and recover cleanly on navigation. | `pnpm test:external-admin` (`original` & `natural`)                                             |
| `isSelected(row.id)` selector inside keyed lists required `+row.id` cast                                                                                                     | **Fixed.** Selectors accept the original row ID (including string IDs) without manual coercion.                                                             | `scripts/native-compiler-admin-contracts.test.mjs`                                              |
| Vite plugin hid compiler warnings unless `onWarn` was passed, and misattributed compile errors across files                                                                  | **Fixed.** Warnings are emitted by default and dependency filenames are verified on both fresh and cached builds.                                           | `scripts/lib/external-vite-diagnostics.mjs`                                                     |

All 8 browser runs execute the full navigation trace (`/posts` → `/posts/1` → cached `/posts` → `/users` → late response while navigating → 404 `/posts/99999` error fallback → cached recovery) with `0` uncaught page errors.

---

## 2. Keyed list identity and update time

The [keyed list check](../scripts/lib/external-keyed-rows.mjs) updates every tenth label in a 1,000-row DOM list, then swaps rows 1 and 998. It checks node identity, focus, text selection and unsaved edits. All three data sources kept the same nodes through both operations.

| Data source                                 | Nodes retained after update | Nodes retained after swap | Median update time |
| ------------------------------------------- | --------------------------: | ------------------------: | -----------------: |
| Nested `$store` with indexed writes         |                       1,000 |                     1,000 |             0.3 ms |
| Manual `createSignal` with a replaced array |                       1,000 |                     1,000 |             0.9 ms |
| Component `$state` with a replaced array    |                       1,000 |                     1,000 |             0.9 ms |

We measured eleven updates after two warmups on Chromium 145 and an unthrottled Apple M1 Max at `7ae1f402`. Each sample starts at a programmatic click and ends after the DOM update and microtask flush, before painting. The check enforces behavior and records timing for reference. The original evaluation used a different benchmark and hardware, so its timings cannot establish a speedup here.

---

## 3. Cross-module setup snapshots

Moving a function to another module can hide its reactive reads from the consumer. Schema 3 metadata records statically recognized synchronous functions as `reader` entries. The example below uses an exported function that reads a signal.

```ts
// state.ts
import { createSignal } from 'fict/advanced'

const count = createSignal(0)
export const readCount = () => count()
```

```tsx
// App.tsx
import { $memo, untrack } from 'fict'
import { readCount } from './state'

export function App() {
  // ❌ Fails closed at compile time with FICT-R006 instead of silently freezing:
  // const value = readCount()

  // ✅ Reactive consumers stay live:
  const live = $memo(() => readCount())
  // ✅ Explicit one-time snapshot when intentional:
  const initial = untrack(() => readCount())

  return (
    <div>
      {live()} / {readCount()} / {initial}
    </div>
  )
}
```

The [compiler consumer tests](../scripts/native-compiler-admin-contracts.test.mjs) cover named and anonymous default exports, static aliases, re-export barrels, namespace members, store destructuring and synchronous helper chains. For a known reader, a setup snapshot that would stay stale in JSX produces `FICT-R006`. A read inside `$memo` or `$effect` counts as a dependency. Calling a pure sibling export still produces the corresponding missing-dependency advisory.

Hook results can mix reader functions, live accessors and event handlers. Destructuring a function keeps it callable. A hook that returns a computed setup snapshot of mutable state can instead produce `FICT-H002`. Some expressions can be compiled as live derivations and need no error.

The RC checks also cover calls through a fixed property of an exported object literal. With `export const counters = { readCount }` in the example above, a consumer calling `counters.readCount()` gets the same protection as a direct import. Within one file the compiler can keep a proven pure signal read live as a derivation. It must avoid replaying unrelated side effects.

For packaged libraries, the Vite publisher writes `fict.exportsV3`. Both Vite and Webpack consumers select the newest declared metadata per public subpath. Rebuild and republish the library to include newly recognized members. Upgrading only the consumer cannot recover missing information from an older package.

Missing reader metadata, arbitrary callback dispatch, dynamic getters and runtime keys can hide reads. The compiler can withhold the [missing-dependency advisories](./diagnostic-codes.md) `FICT-M001` and `FICT-E001` when it cannot identify the callee. Silence gives no guarantee that a setup snapshot will update. Call the reader in JSX or inside an explicit reactive callback when its value should stay live.

---

## 4. Client bundle measurements

For a later comparison of locally packed `0.39.0` builds, see
[production CSR bundle measurements](./csr-application-size.md).

Both revisions used the same pinned admin, tooling and packaging procedure. The table totals all emitted production JavaScript assets in bytes. Each file was compressed separately. `fineGrainedDom` selects the default DOM output when enabled and VNode output when disabled.

| Admin and output        | Minified at `7ae1f402` | Gzip at `77984aac` | Gzip at `7ae1f402` | Gzip saved |
| ----------------------- | ---------------------: | -----------------: | -----------------: | ---------: |
| `original`, default DOM |                124,733 |             44,269 |             42,156 |      2,113 |
| `original`, VNode       |                102,478 |             36,831 |             35,029 |      1,802 |
| `natural`, default DOM  |                118,931 |             42,328 |             40,235 |      2,093 |
| `natural`, VNode        |                 97,070 |             35,084 |             33,270 |      1,814 |

These builds saved 1,802–2,113 gzip bytes relative to `77984aac`. Client-only entry points can omit eager hydration, SSR reflection and unused transition tracking. The [bundler smoke test](../scripts/runtime-bundler-smoke.mjs) checks what ships in sample bundles. The application totals include all changes between the two revisions. See the [external admin test plan](./testing/external-admin.md) for the historical `0.36.0` figures.

### Package entry budgets

`pnpm size` checks individual entry points with esbuild and Brotli against [the configured limits](../.size-limit.mjs). The full ESM entry had 99 bytes of headroom at `7ae1f402`. These measurements use a different compressor and input from the application table.

| Entry                                 | Brotli bytes | Limit in bytes |
| ------------------------------------- | -----------: | -------------: |
| `fict` full ESM                       |       33,301 |         33,400 |
| `fict` full CJS                       |       42,365 |         43,000 |
| `fict/advanced` `{ createAsyncMemo }` |        7,742 |          8,500 |
| `fict` `{ createMemo }`               |        3,052 |          5,000 |
| `fict` `{ $store, batch }`            |        5,581 |          8,000 |
| `fict/plus` `{ resource }`            |       10,450 |         12,000 |

---

## 5. Documentation and starter

- The [documentation workflow](../.github/workflows/docs.yml) builds and tests the site on relevant changes to `main`. Deployment requires [GitHub Pages configured for GitHub Actions](../packages/docs-site/README.md).
- The source in `examples/counter-basic` depends on the workspace. [Pack the starter](../packages/docs-site/docs/examples/index.md#standalone-counter) to resolve those dependencies. The packed starter installed outside the workspace with both npm and pnpm 9.1.1, using published `0.38.0` dependencies. Both builds passed type checking and Chromium displayed `0 → 2 → 4` after two clicks.
- The [onboarding tests](../scripts/native-compiler-onboarding-docs.test.mjs) extract examples from the docs, type-check them and run a Vite consumer. They cover router links, portal teardown, hook and effect tests, transitions and setup snapshots. The [async examples](../scripts/native-compiler-async-docs.test.mjs) exercise both plain and accessor resource arguments.

---

## 6. Explicit Compiler Boundaries and v1.0 RC Soak Criteria

The checks above cover the documented static forms. Keep these boundaries explicit in applications.

- Synchronous reads before `await` are tracked. Use `$async` or `resource` for UI-facing async values.
- Use [`$store`](./store-api.md) for deep mutation of plain records and arrays. Replace properties holding maps, sets, dates or class instances to notify readers. Use stable IDs or the same proxy for reference lookups.
- Use `untrack(() => readCount())` for a deliberate one-time snapshot. The compiler needs a known reader and a visible consumer to diagnose stale setup values.

### Development and deployment boundaries

- **Vite updates.** Vite can replace a self-accepting plain stylesheet while preserving the document and component state. Editing TSX still reloads by default. The [experimental Vite option](../packages/vite-plugin/README.md#experimental-tsx-state-preservation) preserves local scalar state for compatible leaf edits. Save important drafts before editing.
- **Compiler host.** The [playground](../packages/playground/README.md) runs Vite on a server. The compiler requires a supported native Node host, with no in-browser WASM backend. [ADR-0002](./adr/0002-native-compiler-support-matrix.md) requires eight native targets on both Node 22 and 24 for a stable release.
- **SSR and hydration.** Use eager rendering and hydration for Core applications. Resumable SSR (`resumable: true`), `renderToPartial` (`@fictjs/ssr/experimental`) and `fict/experimental/loader` remain Preview. The [snapshot compatibility window and hosted deployment checks](./preview-degradation-audit.md#remaining-graduation-work) are still open. Preview serialization rejects async graph slots with `FICT-PREVIEW-ASYNC`. [Core async rendering and hydration](./async-ssr-hydration.md) remain available.

### Criteria to promote `1.0.0-rc.*` to `1.0.0`

1. Run `pnpm test:external-admin` on the candidate source. Repeat the consumer checks with published RC tarballs, including downstream applications using `fictjs/hooks` and `fictjs/shadcn`. Resolve stale UI and lifecycle leaks before promotion.
2. Pass `pnpm release:verify` locally and check the [CI platform matrix](../.github/workflows/ci.yml) for the release revision. A local host build covers only its own native target.
3. Keep the [post-v1 roadmap](./post-v1-roadmap.md) up to date for state-preserving HMR, published DevTools, compiler visualization and further client bundle reductions.
