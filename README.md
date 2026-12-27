<p align="center">
  <a href="https://github.com/fictjs/fict">
    <img src="./logo.png" alt="Fict Logo" width="160" />
  </a>
</p>

<h1 align="center">Fict</h1>

<p align="center">
  <strong>Reactive UI with zero boilerplate.</strong><br/>
  Write JavaScript; let the compiler handle signals, derived values, and DOM updates.
</p>

<p align="center">
  <a href="https://github.com/fictjs/fict/actions"><img src="https://github.com/fictjs/fict/workflows/CI/badge.svg" alt="CI" /></a>
  <a href="https://www.npmjs.com/package/fict"><img src="https://img.shields.io/npm/v/fict.svg?colorB=brightgreen" alt="npm version" /></a>
  <a href="https://www.npmjs.com/package/fict"><img src="https://img.shields.io/npm/dm/fict.svg" alt="npm downloads" /></a>
  <a href="https://github.com/fictjs/fict/blob/main/LICENSE"><img src="https://img.shields.io/npm/l/fict" alt="license" /></a>
</p>

<p align="center">
  <a href="#quick-start">Quick Start</a> ·
  <a href="#core-concepts">Core Concepts</a> ·
  <a href="#examples">Examples</a> ·
  <a href="./packages/docs-site/docs/guide/index.md">Guides</a> ·
  <a href="#documentation">Reference Docs</a>
</p>

---

```jsx
function Counter() {
  let count = $state(0)
  const doubled = count * 2 // auto-derived

  return <button onClick={() => count++}>{doubled}</button>
}
```

**No `useMemo`. No dependency arrays. No `.value`. Just JavaScript.**

---

## Why Fict?

> _"Write JavaScript; the compiler handles reactivity."_
> No `.value`, no deps arrays, no manual memo wiring. Not pitching "better React/Vue/Svelte" — Fict is a **different mental model**: compile-time reactivity on plain JS. The gain: **less code, lower cognitive overhead**.

<table>
  <thead>
    <tr>
      <th>Pain Point</th>
      <th>React</th>
      <th>Vue 3</th>
      <th>Solid</th>
      <th>Svelte 5</th>
      <th>Fict ✨</th>
    </tr>
  </thead>
  <tbody>
    <tr>
      <td><strong>State syntax</strong></td>
      <td><code>useState()</code> + setter</td>
      <td><code>ref()</code> + <code>.value</code></td>
      <td><code>createSignal()</code> + <code>()</code></td>
      <td><code>$state()</code></td>
      <td><code>$state()</code></td>
    </tr>
    <tr>
      <td><strong>Derived values</strong></td>
      <td><code>useMemo</code> + deps</td>
      <td><code>computed()</code></td>
      <td><code>createMemo()</code></td>
      <td><code>$derived()</code></td>
      <td><strong>automatic</strong> 🔥</td>
    </tr>
    <tr>
      <td><strong>Props destructure</strong></td>
      <td>✅</td>
      <td>⚠️ breaks reactivity</td>
      <td>❌ breaks reactivity</td>
      <td>✅ (<code>$props()</code>)</td>
      <td>✅</td>
    </tr>
    <tr>
      <td><strong>Control flow</strong></td>
      <td>native JS</td>
      <td><code>v-if</code>/<code>v-for</code></td>
      <td><code>&lt;Show&gt;</code>/<code>&lt;For&gt;</code></td>
      <td><code>{#if}</code>/<code>{#each}</code></td>
      <td>native JS</td>
    </tr>
  </tbody>
</table>

**Fict's bet:**

- React-style TSX ergonomics with destructuring-friendly props and native
  control flow.
- Solid-style fine-grained DOM updates without getter calls in component code.
- Compile-time guarantees that fail closed when the compiler cannot prove
  reactive behavior.

The goal is not to be the smallest possible runtime. Fict trades compiler
complexity for React-like authoring, automatic derivation, package metadata,
and strict reactivity guarantees.

---

## Quick Start

In a Vite TypeScript project, install the Fict runtime and the plugin that compiles its macros. The counter below uses `src/main.tsx` and a `<div id="app"></div>` in `index.html`. To start from an empty directory, follow [Getting Started](./packages/docs-site/docs/guide/getting-started.md).

```bash
npm install fict
npm install -D @fictjs/vite-plugin
```

<details>
<summary><strong>📦 Counter App — full example</strong></summary>

```tsx
import { $state, render } from 'fict'

export function Counter() {
  let count = $state(0)
  const doubled = count * 2 // auto-derived

  return (
    <div class="counter">
      <h1>Fict Counter</h1>
      <div class="card">
        <button onClick={() => count--}>-</button>
        <span class="count">{count}</span>
        <button onClick={() => count++}>+</button>
      </div>
      <p class="doubled">Doubled: {doubled}</p>
    </div>
  )
}

render(() => <Counter />, document.getElementById('app')!)
```

</details>

<details>
<summary><strong>⚙️ Vite config</strong></summary>

```ts
// vite.config.ts
import { defineConfig } from 'vite'
import fict from '@fictjs/vite-plugin'

export default defineConfig({
  plugins: [fict()],
})
```

</details>

<details>
<summary><strong>🔧 TypeScript config</strong></summary>

Merge these options into the application tsconfig.

```json
{
  "compilerOptions": {
    "jsx": "preserve",
    "jsxImportSource": "fict"
  }
}
```

</details>

---

## Trying Fict Locally

`@fictjs/compiler` runs as a native Rust N-API addon (see [ADR-0002](./docs/adr/0002-native-compiler-support-matrix.md)), so browser WebContainers sandboxes (such as StackBlitz) cannot execute it directly. To try Fict in under a minute on Node.js 22.18+ or 24+:

- Run the [Vite counter](./examples/counter-basic) in an installed workspace with `pnpm --dir examples/counter-basic dev`. To install the example separately, follow the [standalone counter instructions](./packages/docs-site/docs/examples/index.md#standalone-counter).
- Follow [Getting Started](./packages/docs-site/docs/guide/getting-started.md) to build a counter in a new project.

---

## Core Concepts

### `$state` — Reactive data

```ts
let count = $state(0)

count++ // ✅ direct mutation
count = count + 1 // ✅ assignment
```

### Automatic derivations — No `useMemo` needed

```ts
let price = $state(100)
let quantity = $state(2)

const subtotal = price * quantity // auto-derived
const tax = subtotal * 0.1 // auto-derived
const total = subtotal + tax // auto-derived
```

The compiler builds a dependency graph and only recomputes what's needed.
Single-use derived values, including proven scalar JSX text bindings, may be inlined as an optimization.
Unused implicit scalar memos can be removed under the same value proof; use `$memo` to
force an explicit memo node. See the [inlining and elimination rules](docs/derived-memo-inlining.md).

### `$effect` — Side effects

```ts
$effect(() => {
  console.log(`count is now ${count}`)
  return () => {
    /* cleanup */
  }
})
```

An effect first runs when the component's elements are in the DOM and refs are set. After a change of
state that it reads, it runs again as soon as the DOM shows that change.

---

## Execution Model: Not React, Not Solid

> **This is the most important concept to understand.**

```tsx
function Counter() {
  console.log('A') // 🔵 Runs ONCE
  let count = $state(0)
  const doubled = count * 2
  console.log('B', doubled) // 🟢 Runs on EVERY count change
  return (
    <button onClick={() => count++}>
      {(console.log('C'), doubled)} {/* 🟢 Runs on every change */}
      {(console.log('D'), 'static')} {/* 🔵 Runs ONCE */}
    </button>
  )
}
```

| Phase                        | Output            | Why                  |
| :--------------------------- | :---------------- | :------------------- |
| **Initial render**           | `A → B 0 → C → D` | Everything runs once |
| **After click** (count: 0→1) | `B 2 → C`         | A and D don't run!   |

### The mental model

| Framework | What happens on state change                                     |
| :-------- | :--------------------------------------------------------------- |
| React     | Entire component function re-runs                                |
| Solid     | Component runs once; you manually wrap derived values            |
| **Fict**  | Component runs once; **code depending on state** auto-recomputes |

Fict splits your component into **reactive regions**:

- 🔵 Code before `$state`: runs **once**
- 🟢 Expressions using state (`count * 2`): **recompute** when dependencies change
- 🔵 Static JSX: runs **once**

---

## Examples

Runnable examples live under `examples/`, including Vite, Webpack, SSR, streaming, resumability,
forms, dashboards, nested routing, and auth/error/loading flows. The docs index at
`packages/docs-site/docs/examples/index.md` lists the current set.

### Conditional rendering

```tsx
function App() {
  let show = $state(true)

  return (
    <div>
      {show && <Modal />}
      {show ? <A /> : <B />}
    </div>
  )
}
```

No `<Show>` or `{#if}` — just JavaScript.

### List rendering

```tsx
function TodoList() {
  let todos = $state([
    { id: 1, text: 'Learn Fict' },
    { id: 2, text: 'Build something' },
  ])

  return (
    <ul>
      {todos.map(todo => (
        <li key={todo.id}>{todo.text}</li>
      ))}
    </ul>
  )
}
```

No `<For>` or `v-for` — just `.map()`.

### Async data fetching

```tsx
import { $async, $state, ErrorBoundary, Suspense } from 'fict'

async function fetchUserName(id: number, signal: AbortSignal) {
  const response = await fetch(`/api/user/${id}`, { signal })
  if (!response.ok) throw new Error(`Request failed: ${response.status}`)
  const user = (await response.json()) as { name: string }
  return user.name
}

function UserProfile() {
  let userId = $state(1)
  const name = $async(context => fetchUserName(userId, context.signal))
  return (
    <section>
      <button onClick={() => userId++}>Next user</button>
      <ErrorBoundary resetKeys={userId} fallback={error => <p>{String(error)}</p>}>
        <Suspense fallback={<p>Loading…</p>}>
          <p>{name}</p>
        </Suspense>
      </ErrorBoundary>
    </section>
  )
}
```

`$async` exposes the resolved value of an owned async graph node. Inputs are
captured synchronously; replacement and disposal abort obsolete work. Readiness
propagates through derived values and bindings to Suspense and ErrorBoundary.
Use `resource` from `fict/plus` when you also need shared requests or cache policy.
Ordinary Promise-valued memos keep their existing behavior, and native `await`
does not preserve reactive tracking. See the [async declaration guide](docs/async-declarations.md)
and the runnable [async data example](examples/async-data).

### Props stay reactive

```tsx
function Greeting({ name, age = 18 }: { name: string; age?: number }) {
  const label = `${name} (${age})` // auto-derived from props
  return <span>{label}</span>
}
```

Destructuring works. No `toRefs()` or special handling needed.

---

## What Fict Compiles To

```tsx
// ✍️ Your code
function Counter() {
  let count = $state(0)
  const doubled = count * 2
  return <div>{doubled}</div>
}

// ⚡ Compiled output (simplified)
function Counter() {
  const count = createSignal(0)
  const doubled = createMemo(() => count() * 2)

  const div = document.createElement('div')
  createEffect(() => {
    div.textContent = doubled()
  })
  return div
}
```

You write the simple version. The compiler generates the efficient version.

---

## Advanced Features

### Error Boundaries

```tsx
import { ErrorBoundary } from 'fict'
;<ErrorBoundary fallback={err => <p>Error: {String(err)}</p>}>
  <RiskyComponent />
</ErrorBoundary>
```

### Suspense

```tsx
import { Suspense } from 'fict'
import { reactive } from 'fict/advanced'
import { resource, lazy } from 'fict/plus'

const userResource = resource({
  suspense: true,
  fetch: (_, id: number) => fetch(`/api/user/${id}`).then(r => r.json()),
})

const LazyChart = lazy(() => import('./Chart'))

function Profile(props: { id: number }) {
  const user = userResource.read(reactive(() => props.id))
  return (
    <Suspense fallback="Loading...">
      <h1>{user.data?.name}</h1>
      <LazyChart />
    </Suspense>
  )
}
```

### SSR Streaming

Fict SSR supports shell-first streaming with Suspense boundary patching:

```tsx
import { renderToPipeableStream } from '@fictjs/ssr'

const { pipe, shellReady, allReady } = renderToPipeableStream(() => <App />, {
  mode: 'shell',
})

pipe(res)
await shellReady
await allReady
```

<details>
<summary><strong>🧪 Partial prerendering (Preview)</strong></summary>

```tsx
import { renderToPartial } from '@fictjs/ssr/experimental'

const { shell, stream } = renderToPartial(() => <App />, { mode: 'shell' })
// shell: complete fallback HTML
// stream: deferred boundary patches
```

`renderToPartial` is an advanced API (Preview in v1.0).
Resumable handlers and partial prerendering are active preview work, not a
stable Qwik-compatible contract.

</details>

### Deep Stores (`$store`) and `fict/plus`

```tsx
import { $state, $store, untrack } from 'fict'
import { resource, lazy } from 'fict/plus'

// Deep reactivity with path-level tracking
const user = $store({ name: 'Alice', address: { city: 'London' } })
user.address.city = 'Paris' // fine-grained update

// Derived values are auto-memoized, just like $state
const greeting = `Hello, ${user.name}` // auto-derived

// Method chains are also auto-memoized
const store = $store({ items: [1, 2, 3, 4, 5] })
const doubled = store.items.filter(n => n > 2).map(n => n * 2) // auto-memoized

// Cached async requests and code-split components live in `fict/plus`
const LazyDetails = lazy(() => import('./Details'))
const posts = resource(({ signal }, page: number) =>
  fetch(`/api/posts?page=${page}`, { signal }).then(r => r.json()),
)

function Example(props: { key: 'items' }) {
  let count = $state(0)
  // Dynamic property access works with runtime tracking
  const value = store[props.key]
  // Any function can receive reactive values; the call runs again when they change
  const result = externalLib.compute(count)
  // `untrack` takes a one-time snapshot instead
  const initial = untrack(() => externalLib.compute(count))
  const list = posts.read(count)
  return <LazyDetails value={value} result={result} initial={initial} posts={list.data} />
}
```

<details>
<summary><strong>📊 <code>$store</code> vs <code>$state</code></strong></summary>

| Feature        | `$state`                   | `$store`                 |
| :------------- | :------------------------- | :----------------------- |
| Depth          | Shallow                    | Deep (nested objects)    |
| Access         | Direct value               | Proxy-based              |
| Mutations      | Reassignment               | Direct property mutation |
| Derived values | Auto-memoized              | Auto-memoized            |
| Best for       | Primitives, simple objects | Complex nested state     |

`$store` is the only user-facing deep store API. Internal `createStore` helpers
exist for compiler/runtime infrastructure and should not be imported by app code.

</details>

---

## Control Flow and Branch Reactivity

Fict components execute once on mount. Reactive updates happen through bindings/memos.

**JSX-only reads → fine-grained DOM updates:**

```tsx
let count = $state(0)
return <div>{count}</div> // Only the text node updates
```

**Control flow returns → compiler emits reactive branch bindings:**

```tsx
let count = $state(0)
if (count > 10) return <Special /> // branch swaps reactively when count changes
return <Normal />
```

The compiler detects supported patterns (`if-return`, `switch-return`, `try` blocks containing
return branches) and lowers them to reactive conditionals.

---

## Framework Comparison

| Feature           | React+Compiler | Solid            | Svelte 5        | Vue 3             | Fict ✨       |
| :---------------- | :------------- | :--------------- | :-------------- | :---------------- | :------------ |
| State syntax      | `useState()`   | `createSignal()` | `$state()`      | `ref()`           | `$state()`    |
| Read state        | `count`        | `count()`        | `count`         | `count.value`     | `count`       |
| Update state      | `setCount(n)`  | `setCount(n)`    | `count = n`     | `count.value = n` | `count = n`   |
| Derived values    | auto           | `createMemo()`   | `$derived()`    | `computed()`      | **auto**      |
| Props destructure | ✅             | ❌               | via `$props()`  | via `toRefs()`    | ✅            |
| Control flow      | native JS      | `<Show>`/`<For>` | `{#if}/{#each}` | `v-if/v-for`      | native JS     |
| File format       | `.jsx`/`.tsx`  | `.jsx`/`.tsx`    | `.svelte`       | `.vue`            | `.jsx`/`.tsx` |
| Rendering         | VDOM           | fine-grained     | fine-grained    | fine-grained      | fine-grained  |

---

## Performance

### Keyed table · December 21, 2026

Fict workspace `388fe8b5` ranked **second for page memory** in two runs
of the same five-framework benchmark. Its memory score was **2.20% lower
than Svelte 5’s** in the first run and **1.18% lower** in a fresh
[replay from the archive](./docs/runtime-memory-2026-12-21.md#reproduction-from-the-archive).
Fict used the least memory with 1,000 rows in both runs. Svelte 5 used
less at startup. The table shows the first run’s independent measurements.

| Framework      | Page memory | CPU equal | CPU default |
| -------------- | ----------: | --------: | ----------: |
| Solid          |     1.01511 |  1.033029 |    1.023916 |
| Fict           |     1.13562 |  1.062163 |    1.073387 |
| Svelte 5       |     1.16117 |  1.078891 |    1.059055 |
| Vue Vapor      |     1.28052 |  1.011828 |    1.007933 |
| React Compiler |     2.05830 |  1.675492 |    1.431309 |

Lower scores are better. Page memory combines startup, 1,000 rows and
five create/clear cycles across 20 groups. CPU uses five repeat rounds,
with equal weights on means or the benchmark's default weights on medians.
Fict ranked third by equal-weight CPU and fourth by default CPU in both
runs. All 14 CPU rounds, including the primary rounds, met the **≤1.10**
equal-weight target on an Apple M1 Max with Chrome 159.

[Results and method](./docs/runtime-memory-2026-12-21.md) ·
[Lifecycle tests](./docs/runtime-lifetime-2026-12-21.md) ·
[Samples and builds](./docs/benchmarks/runtime-memory-2026-12-21.tar.gz) ·
[Published 0.37.0 results](./docs/runtime-benchmark.md#fict-0370-from-npm--2026-12-15)

Run `node scripts/runtime-memory-results.mjs --check-docs` to verify the
workspace scores and tables offline. Add `--replay` for the second run.

<details>
<summary>Earlier workspace comparison · December 16, 2026</summary>

<!-- runtime-benchmark:start -->

### js-framework-benchmark · Fict workspace · 2026-12-16

The workspace build reduced weighted CPU time by **7.5%** and page memory
with 1,000 rows by **34.3%** compared with a fresh baseline that matched the
npm 0.37.0 bundle byte for byte. These results apply to commit
[`988ff419`](https://github.com/fictjs/fict/tree/988ff419a110d34b413a1a79937630fda4a63128).

Fict ranked fourth by weighted medians and third by equal-weight means
among five keyed implementations. The benchmark's default CPU score was
**1.080493**. The equal-weight score of **1.065656** met Fict's **≤1.10** target
in the pooled sample. Both individual rounds also met that target.

| Median total time (ms)          | Vue Vapor |  Solid | Svelte 5 |   Fict | React Compiler |
| :------------------------------ | --------: | -----: | -------: | -----: | -------------: |
| Create rows (1k)                |     30.10 |  29.85 |    30.50 |  32.55 |          36.00 |
| Replace all rows (1k)           |     33.95 |  34.10 |    35.40 |  38.05 |          42.45 |
| Partial update (every 10th row) |     16.70 |  17.20 |    17.65 |  18.40 |          23.30 |
| Select row                      |      5.20 |   6.15 |     8.30 |   5.75 |          12.50 |
| Swap rows                       |     20.20 |  20.00 |    20.65 |  20.10 |         135.70 |
| Remove row                      |     16.15 |  16.30 |    16.40 |  16.00 |          18.50 |
| Create many rows (10k)          |    323.65 | 322.60 |   331.05 | 341.85 |         493.10 |
| Append rows (1k to 1k)          |     36.65 |  35.65 |    36.10 |  39.20 |          41.60 |
| Clear rows (1k)                 |     14.15 |  15.50 |    15.80 |  15.65 |          25.00 |
| **Weighted score (medians)**    |    1.0069 | 1.0243 |   1.0604 | 1.0805 |         1.4334 |
| **Equal-weight score (means)**  |    1.0066 | 1.0243 |   1.0743 | 1.0657 |         1.6824 |

Times are median milliseconds from click to render on an Apple M1 Max
running headless Chrome 159. Lower is better. Round B reversed the order
of both operations and frameworks. Together the rounds yielded 30 samples
per operation per framework, with 50 for selection. Both scores normalize
each operation to the fastest of these five builds and take a geometric mean.

After garbage collection, page memory with 1,000 rows fell from 5.687 MiB to
**3.739 MiB**. The workspace application transferred **27.4 KiB** of HTML and
JavaScript with Brotli compression.

Vue Vapor 3.6.0-rc.5 · Solid 1.9.3 · Svelte 5.42.1 · Fict workspace `988ff419` · React 19.0.0 with babel-plugin-react-compiler 19.0.0-beta-37ed2a7-20241206.

[Full results and method](./docs/runtime-benchmark.md) ·
[Raw samples and builds](./docs/benchmarks/runtime-workspace-2026-12-16.json) ·
[Reproduction](./docs/runtime-benchmark.md#reproduce-the-workspace-comparison) ·
[Published 0.37.0 results](./docs/runtime-benchmark.md#fict-0370-from-npm--2026-12-15)

<!-- runtime-benchmark:end -->

Use `node scripts/runtime-benchmark-report.mjs --check-readme` to verify
the earlier comparison.

</details>

---

## Status & Roadmap

Keep the Core packages you use on the same version. When upgrading, update any installed SSR and Router packages in the same command and check that their peer ranges accept the shared runtime. See [package compatibility](./SCOPE.md#using-core-with-satellites) and the [release guide](./.github/RELEASE.md).

### ✅ Completed

- [x] Compiler with HIR/SSA
- [x] Stable `$state` / `$effect` semantics
- [x] Automatic derived value inference
- [x] Explicit `$async` declarations and owned async graph composition
- [x] `$store` in `fict`, `resource`/`lazy` in `fict/plus`
- [x] `startTransition`, `useTransition`, `useDeferredValue` in `fict`
- [x] Vite plugin
- [x] ESLint plugin
- [x] Support sourcemap
- [x] DevTools (repository-built; npm distribution planned)
- [x] Router
- [x] Testing library
- [x] SSR / streaming

### 🗺️ Planned

- [x] Initial migration guide from React/Vue/Svelte/Solid
- [ ] Framework-specific migration recipes and maintained real-world templates

---

## Documentation

Use the [versions guide](./packages/docs-site/docs/guide/versions.md) to find the tagged README and API reference for the packages in your lockfile.

| Doc                                                                      | Description                                                    |
| :----------------------------------------------------------------------- | :------------------------------------------------------------- |
| [Architecture](./docs/architecture.md)                                   | How the compiler and runtime work                              |
| [API Reference](./docs/api-reference.md)                                 | Complete API documentation                                     |
| [Compiler Spec](./docs/compiler-spec.md)                                 | Formal semantics                                               |
| [Reactive Graph Trace](./docs/reactive-graph-trace.md)                   | Source plans and final helper calls                            |
| [Reactivity Qualification](./docs/reactivity-review-fixes-2026-09-14.md) | Implementation status and local validation evidence            |
| [v1.0 RC Real-World Validation](./docs/v1-rc-real-world-validation.md)   | Marmelab admin verification, keyed list perf, CSR bundle audit |
| [Async Declarations](./docs/async-declarations.md)                       | Owned resolved values and continuations                        |
| [Async Graph Contract](./docs/async-graph-contract.md)                   | Readiness, stale values and cleanup                            |
| [Async SSR and Hydration](./docs/async-ssr-hydration.md)                 | Request ownership and client handoff                           |
| [Migration Guide](./docs/migration-guide.md)                             | React/Vue/Svelte/Solid migration                               |
| [Async Migration](./docs/async-migration-guide.md)                       | Owned async nodes, Resource policy and continuation boundaries |
| [Strict Guarantee Cookbook](./docs/strict-guarantee-cookbook.md)         | Fail-closed diagnostic rewrites                                |
| [Store API](./docs/store-api.md)                                         | `$state` vs `$store` ownership                                 |
| [Release Policy](./docs/release-policy.md)                               | SemVer and changelog standards                                 |
| [Scope Contract](./SCOPE.md)                                             | Core/Satellite/Preview/Internal tiers                          |
| [Preview Policy](./docs/PREVIEW.md)                                      | Preview surface + degradation contract                         |
| [ESLint Rules](./docs/eslint-rules.md)                                   | Linting configuration                                          |
| [Diagnostic Codes](./docs/diagnostic-codes.md)                           | Compiler warnings reference                                    |
| [Config Profiles](./docs/config-profiles.md)                             | Recommended dev/CI/prod settings                               |
| [Compiler Maintenance](./docs/compiler-maintenance.md)                   | Compiler complexity guardrails                                 |
| [Cycle Protection](./docs/cycle-protection.md)                           | Dev-mode infinite loop detection                               |
| [SSR SEO Guide](./docs/ssr-seo.md)                                       | SEO best practices for SSR pages                               |
| [Runtime Benchmarks](./docs/runtime-benchmark.md)                        | Keyed operations, page memory, transfer size and first paint   |
| [SSR Performance](./docs/ssr-performance.md)                             | Snapshot size & render-mode tuning                             |
| [SSR Deployment](./docs/ssr-deployment.md)                               | Vercel/Cloudflare/edge deployment                              |
| [Security Boundaries](./docs/architecture/security-boundaries.md)        | HTML/snapshot/CSP/isolation review                             |
| [DevTools](./packages/devtools/README.md)                                | Vite plugin usage & auto-injection                             |

<details>
<summary><strong>🔍 Linting & diagnostics</strong></summary>

Install `@fictjs/eslint-plugin` and enable `fict.configs.recommended` in ESLint 9+ flat config (`eslint.config.js`):

```js
import fict from '@fictjs/eslint-plugin'

export default [fict.configs.recommended]
```

Key rules: nested component definitions (FICT-C003), missing list keys (FICT-J002), memo side effects (FICT-M003), empty `$effect` (FICT-E001), component return checks (FICT-C004), plus `$state` placement/alias footguns.

- Recommended config mirrors compiler warnings so IDE diagnostics stay aligned with build output.
- For strict CI gates, enable compiler `strictReactivity: true` to escalate the `FICT-R006` control-flow fallback diagnostic to a build error.
- `strictGuarantee` is enabled by default: code whose output would silently keep an old value fails the build. Diagnostics with the severity `info` are hints and never fail it.
- Production compilation (`NODE_ENV=production`) force-enables `strictGuarantee` even when an integration opts out.
- Use `strictGuarantee: false` only for non-production migration inventory. The maintained benchmark requires strict compilation.
- CI can force strict mode with `FICT_STRICT_GUARANTEE=1` during build steps.
- Guarantee boundary reference: `docs/reactivity-guarantee-matrix.md`.
- `pnpm test:strict-applications` runs the maintained production build/browser corpus. See [application coverage, boundary counts and migration evidence](./docs/testing/strict-application-corpus.md).

</details>

---

## FAQ

<details>
<summary><strong>Is Fict production-ready?</strong></summary>

Check the [latest published version](https://www.npmjs.com/package/fict) and the [changelog](./packages/fict/CHANGELOG.md). Minor releases before 1.0 can introduce breaking changes. Test critical applications against the versions in your lockfile and review [Known Limitations](#known-limitations). The [API freeze](./docs/api-freeze-v1.md) describes the compatibility guarantees for Core 1.x.

</details>

<details>
<summary><strong>Does Fict use a virtual DOM?</strong></summary>

By default the compiler emits direct DOM operations for fine-grained updates. Setting `fineGrainedDom: false` in the [Vite plugin](./packages/vite-plugin/README.md) selects the VNode path.

</details>

<details>
<summary><strong>How does Fict handle arrays?</strong></summary>

Default: immutable style (`todos = [...todos, newTodo]`). For deep mutations,
use spread to create new immutable data, or use Immer/Mutative, or use `$store`
from `fict`.

</details>

<details>
<summary><strong>Can I use existing React components?</strong></summary>

Not directly. Fict compiles to DOM operations, not React elements.

</details>

<details>
<summary><strong>How big is the runtime?</strong></summary>

Bundle size depends on the imported entry points and tree shaking. The
[benchmark size measurements](./docs/runtime-memory-2026-12-21.md#transfer-and-package-size)
include the table application, HTML and runtime code. For individual package
imports, see the [measured entry sizes](./docs/runtime-memory-2026-12-21.md#transfer-and-package-size)
and [bundle size budgets](./.size-limit.mjs).

</details>

---

## Known Limitations

The compiler has some limitations when handling conditional rendering patterns.

### Control-flow patterns supported

- Multiple sequential `if-return` branches are compiled into reactive conditionals.
- `if` blocks without `return` are auto-wrapped so reactive side effects still update.
- Nested branch logic (e.g. inner `if`/`switch`) and reactive prelude reads before
  `return` are automatically kept reactive. When fine-grained lowering is not possible,
  the compiler enables a safe runtime fallback that tracks branch reads and re-runs
  the active branch.

---

## Acknowledgments

Fict is built upon the brilliant ideas and relentless innovation of the open-source community. We express our deepest respect and gratitude to these projects:

- **[React](https://react.dev/)** — For defining the modern era of UI development. Its component model and declarative philosophy set the standard for developer experience.
- **[React Compiler](https://react.dev/learn/react-compiler)** — For proving that automatic memoization and compiler-owned reactivity can reduce manual dependency bookkeeping while preserving React semantics.
- **[Solid](https://www.solidjs.com/)** — For pioneering fine-grained reactivity and demonstrating the power of compilation. Its architecture is the bedrock upon which Fict's performance is built.
- **[Qwik](https://qwik.dev/)** — For its outstanding resumability-first SSR vision. Its approach to instant interactivity has been a major inspiration for Fict's resumable SSR direction.
- **[Million.js](https://million.dev/)** — For exploring compiler-assisted React performance and helping popularize the idea that UI performance can be shifted from runtime work into build-time analysis.
- **[alien-signals](https://github.com/stackblitz/alien-signals)** — For pushing the boundaries of signal performance. Its implementation provided critical guidance for Fict's reactive system.

---

<p align="center">
  <a href="https://github.com/fictjs/fict/blob/main/LICENSE">MIT License</a> · © Fict Contributors
</p>
