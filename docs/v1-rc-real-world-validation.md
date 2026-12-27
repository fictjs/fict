---
type: report
title: v1.0 RC real-world validation and response to external feedback
description: Reproducible v1.0 RC verification results against the Marmelab admin evaluation, keyed list benchmarks, cross-module reader guarantees, CSR bundle audit, and RC soak criteria.
owner: Fict maintainers
status: active
tags: [release, v1-rc, validation, reactivity, performance, bundle-size]
---

# v1.0 RC Real-World Validation

Before tagging `1.0.0`, we turned the most concrete external evaluation of Fict — Guillaume Pierson's October 22, 2026 review on the Marmelab blog ([_"What Fict's Compiler Can't See"_](https://marmelab.com/blog/2026/10/22/what-ficts-compiler-cant-see.html), evaluated on `fict@0.36.0` using [`marmelab/fict-exploration@79e17591`](https://github.com/marmelab/fict-exploration/tree/79e1759168c0c3337972628805d987ad6958e3ce/admin)) and the follow-up discussion on Reddit (`r/javascript/comments/1yq6fui`) — into a permanent, automated release gate (`pnpm test:external-admin`).

This note records what is verified fixed in the **v1.0 RC**, what remains intentionally explicit by design, exact bundle-size and runtime numbers reproduced from packed candidate tarballs, and the soak criteria we are using before promoting RC to `1.0.0`.

---

## 1. Every `0.36.0` Workaround Removed and Verified in Chromium

`pnpm test:external-admin` builds and packs the candidate tarballs (`fict`, `@fictjs/runtime`, `@fictjs/compiler`, `@fictjs/vite-plugin`, and the host native addon), installs them into a clean Vite 8.1.0 + Rolldown 1.1.3 + TypeScript 6.0.3 consumer, and exercises both the **original** `79e17591` admin and a **direct-authoring ("natural")** version with every `0.36.0` workaround stripped out (`scripts/lib/external-admin-source.mjs`) across 8 configurations (`original`/`natural` × `DOM`/`VNode` × `development`/`production`).

| `0.36.0` friction reported by Marmelab                                                                                                                                       | v1.0 RC status                                                                                                                                              | Automated proof                                                                                 |
| ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------- |
| Hash router with `let hash = $state(window.location.hash)` + `window.addEventListener('hashchange', ...)` failed with `FICT-R005`                                            | **Fixed.** Event listeners with matching cleanup can write component `$state` directly; no module-level `createSignal` or `$store` workaround required.     | `pnpm test:external-admin` (`natural`), `scripts/native-compiler-admin-contracts.test.mjs`      |
| `getList.read({ resource: resource.name })` failed with `FICT-R002`; moving `resource()` into the same file vs another file changed whether a named argument stayed reactive | **Fixed.** Inline objects, named variables, and `reactive(() => ...)` track consistently across local, imported, and re-exported `resource()` declarations. | `pnpm test:external-admin` (`natural`), `scripts/native-compiler-resource-regressions.test.mjs` |
| Reading `resource.listFields`, `resource.name`, or `resource.showFields` directly inside `.map()` failed and required hoisting into local `const` copies                     | **Fixed.** Direct prop reads inside `.map()` callbacks work naturally using TypeScript array type facts.                                                    | `pnpm test:external-admin` (`natural`)                                                          |
| Dynamic record lookup `data[field.source]` in JSX failed with `FICT-H` and required extracting a helper function                                                             | **Fixed.** `String(data[f.source] ?? "")` compiles and updates reactively when either `data` or `f.source` changes.                                         | `pnpm test:external-admin` (`natural`)                                                          |
| Named `ErrorBoundary` fallback `function ErrorFallback(err)` produced an empty `<div class="error"></div>` or threw `Invalid hook call` on async fetch errors                | **Fixed.** `ErrorBoundary` invokes fallbacks inside a live component render root; async 404 errors display their message and recover cleanly on navigation. | `pnpm test:external-admin` (`original` & `natural`)                                             |
| `isSelected(row.id)` selector inside keyed lists required `+row.id` cast                                                                                                     | **Fixed.** Selectors accept the original row ID (including string IDs) without manual coercion.                                                             | `scripts/native-compiler-admin-contracts.test.mjs`                                              |
| Vite plugin hid compiler warnings unless `onWarn` was passed, and misattributed compile errors across files                                                                  | **Fixed.** Warnings are emitted by default and dependency filenames are verified on both fresh and cached builds.                                           | `scripts/lib/external-vite-diagnostics.mjs`                                                     |

All 8 browser runs execute the full navigation trace (`/posts` → `/posts/1` → cached `/posts` → `/users` → late response while navigating → 404 `/posts/99999` error fallback → cached recovery) with `0` uncaught page errors.

---

## 2. Keyed List Performance: `$store` `2,240 ms` → `0.3 ms`

On `0.36.0`, Marmelab reported two severe regressions in list rendering:

1. A `.map()` over a `$store` rebuilt all 1,000 rows on every update (`2,240 ms` for updating every 10th row), and deep indexed writes could hit `FICT-H`.
2. A `.map()` over a manual `createSignal` list silently dropped keyed DOM identity (`0 / 1,000` nodes retained, `69.2 ms`).

In the v1.0 RC qualification gate (Chromium 145, Apple M1 Max, 1,000 DOM rows, updating every 10th row and swapping rows `1` and `998` while asserting DOM node identity, `<input>` focus, and unsaved draft text):

| Data source                               |             `0.36.0` retained (update / swap) | v1.0 RC retained (update / swap) | Local median (`0.36.0` → v1.0 RC) |
| ----------------------------------------- | --------------------------------------------: | -------------------------------: | --------------------------------: |
| Nested `$store` with deep indexed writes  | Build stopped (`FICT-H`) / `2,240 ms` unkeyed |                **1,000 / 1,000** |                    — → **0.3 ms** |
| Manual `createSignal` with replaced array |                                       `0 / 0` |                **1,000 / 1,000** |            `69.2 ms` → **1.0 ms** |
| Component `$state` with replaced array    |                               `1,000 / 1,000` |                **1,000 / 1,000** |             `1.3 ms` → **0.9 ms** |

In all three cases, focus and unsaved input text survive both updates and swaps with zero page errors. (As noted in `docs/testing/external-admin.md`, Marmelab's original `js-framework-benchmark` run used CPU throttling on a Ryzen 5 PRO 4650U; the table above compares `0.36.0` and the v1.0 RC on the same unthrottled M1 Max Chromium harness.)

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

For packaged libraries, the Vite publisher writes `fict.exportsV3`. Both Vite and Webpack consumers in this checkout select the newest declared metadata per public subpath. Older schemas omit readers. Arbitrary callback dispatch, dynamic getters and computed keys can hide reads. Use a reactive consumer when the value should stay live, even if the compiler emits no diagnostic.

---

## 4. Honest CSR Bundle-Size Audit

Marmelab measured the `0.36.0` admin at `111.15 kB` minified / `35.83 kB` gzipped (`original | DOM` on Vite 8). Between `0.36.0` and our pre-RC branch, runtime correctness additions (keyed VNode reconciliation, eager hydration, SSR form/media reflection, cleanup snapshots, rollback guards, and async graph nodes) pushed the Vite 8.1.0 + Rolldown 1.1.3 build up to `~134.8 kB` minified (`~45.0 kB` gzip) on `original | DOM` (and `128.71 kB` / `41.02 kB` at the earlier `78b84e0d` checkpoint).

In commit `6a2cffcc`, we audited the emitted CSR chunks under both Rollup (Vite 7) and Rolldown 1.1.3 (Vite 8) and found that CSR builds were retaining eager hydration helpers, SSR marker/form-property reflection, and async transition lease tracking:

- Split hydration dispatch into `hydration-claims.ts` and `hydrate()` / `hydrateComponent()` into `hydrate.ts` so client-only builds drop `hydration.ts` under both Rollup and Rolldown.
- Moved SSR component/child/error-boundary markers and SSR form/media property reflection onto `scopeHost` in `resumable-host.ts` so CSR retains zero SSR markup or property code, guarded by `scripts/runtime-bundler-smoke.mjs`.
- Installed async transition lease tracking lazily from `TransitionScope` so apps without `useTransition` drop transition-lease machinery.
- Deduplicated DOM prop dispatch, boundary attempt lifecycles, keyed list append/recovery paths, and `resource` structural key serialization.

### Verified v1.0 RC production bundle sizes (`Vite 8.1.0 + Rolldown 1.1.3`)

| Configuration                                          | Minified kB | Gzip kB (decimal) | Gzip KiB |
| ------------------------------------------------------ | ----------: | ----------------: | -------: |
| `original` admin, default DOM (`fineGrainedDom: true`) |      124.23 |             42.00 |    41.02 |
| `original` admin, VNode (`fineGrainedDom: false`)      |      101.98 |             34.89 |    34.07 |
| `natural` (direct authoring) admin, default DOM        |      118.43 |             40.10 |    39.16 |
| `natural` (direct authoring) admin, VNode              |       96.58 |             33.14 |    32.36 |

### Verified package entry size budgets (`.size-limit.mjs`, esbuild + Brotli)

| Entry point                                      |     Measured |  Budget |
| ------------------------------------------------ | -----------: | ------: |
| `fict` full ESM (`packages/fict/dist/index.js`)  | **33.18 kB** | 33.4 kB |
| `fict` full CJS (`packages/fict/dist/index.cjs`) | **42.29 kB** | 43.0 kB |
| `fict` `{ createMemo }` (ESM)                    |  **3.05 kB** |  5.0 kB |
| `fict` `{ $store, batch }` (ESM)                 |  **5.58 kB** |  8.0 kB |
| `fict/advanced` `{ createAsyncMemo }` (ESM)      |  **7.74 kB** |  8.5 kB |
| `fict/plus` `{ resource }` (ESM)                 | **10.45 kB** | 12.0 kB |

**Where we are candid about bundle size:** CSR builds now drop 100% of `hydration.ts`, `resumable-host.ts`, `resume.ts`, `ssr-session.ts`, and `TransitionScope` (recovering ~10.5 kB minified / ~3.0 kB gzip vs pre-fix `HEAD` and ~5.2–6.1 kB minified vs `78b84e0d`). However, the full admin app (`40.10 kB` gzip natural DOM / `33.14 kB` gzip natural VNode) is still larger than Solid (`8.44 kB`) or Svelte (`16.47 kB`) because Fict's default build carries both the compiled fine-grained DOM template engine (`createKeyedList`, `insert`, `createConditional`) and the full keyed VNode reconciler + namespace fallback + built-in `resource()` cache/abort/SWR/SSR-isolation + graph-based `Suspense`/`ErrorBoundary` + rollback/cleanup-snapshot guarantees. Continuing to narrow the dual-path DOM + VNode footprint toward the 25–30 kB range remains a top post-RC optimization priority rather than something we pretend is already solved.

---

## 5. Docs Site, Starter, and Onboarding DX

Commit `16946e68` addresses the storefront and onboarding gaps raised in the review:

- **Docs site deployment:** Added a SHA-pinned Node 24 GitHub Pages workflow (`.github/workflows/docs.yml`) and configurable `DOCS_BASE` handling in VitePress, plus expanded API pages (`$async`, `Suspense` & `ErrorBoundary`, `lazy`, `render`/`hydrate`/`createPortal`) and ecosystem guides (`strict-guarantees`, `ssr`, `router`, `testing`, `tooling`).
- **Counter starter** — The source in `examples/counter-basic` uses workspace dependencies. [Pack the starter](../packages/docs-site/docs/examples/index.md#standalone-counter) to resolve them to exact versions. Standalone installs require those versions on npm.
- **Documentation accuracy:** Fixed broken relative `../../docs/` links across all published package READMEs, upgraded ESLint docs to ESLint 9+ flat config (`eslint.config.js`), fixed `const` `$state` reassignment snippets in `@fictjs/testing-library`, expanded `@fictjs/router`'s README, clarified DevTools repository-build status, and documented local Node.js 22.18+/24 setup (explaining clearly why native Rust N-API compiler binaries do not execute in browser WebContainers).

---

## 6. Explicit Compiler Boundaries and v1.0 RC Soak Criteria

The checks above cover the documented static forms. Keep these boundaries explicit in applications.

- Synchronous reads before `await` are tracked. Use `$async` or `resource` for UI-facing async values.
- Use `$store` for deep mutation, or assign a new value to `$state`.
- Use `untrack(() => readCount())` for a deliberate one-time snapshot. The compiler needs a known reader and a visible consumer to diagnose stale setup values.
- Resumable SSR (`resumable: true`), `renderToPartial` (`@fictjs/ssr/experimental`) and `fict/experimental/loader` remain outside the Core 1.0 SemVer promise.

### Criteria to promote `1.0.0-rc.*` to `1.0.0`

1. **External application soak:** Run `pnpm test:external-admin` plus real downstream consumers (including `fictjs/hooks` and `fictjs/shadcn` ecosystems) against published RC tarballs with zero unaddressed silent-stale-UI or lifecycle-leak issues.
2. **Release gate parity:** Full green pass on `pnpm release:verify` (security audits, Rust + JS tests, native compiler matrix, package tarball smoke, SSR matrix, browser E2E, runtime ABI, `.size-limit.mjs`, and `external-admin`).
3. **Explicit post-v1 roadmap:** State-preserving HMR, npm-published DevTools with signal/branch graph inspection, compiler explain visualization, and further CSR dual-path bundle reductions remain tracked cleanly in [`docs/post-v1-roadmap.md`](./post-v1-roadmap.md).
