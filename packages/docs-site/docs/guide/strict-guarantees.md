---
type: guide
title: Strict Guarantees & Diagnostics
description: Understand Fict's fail-closed compiler guarantees, cross-module reactive boundaries, and how to resolve diagnostics.
owner: Fict maintainers
status: active
tags: [guide, compiler, diagnostics, strict-guarantee]
---

# Strict Guarantees & Diagnostics

Fict's core contract is **no silent stale UI**: if the compiler cannot prove that a reactive expression or boundary will stay live at runtime, it fails closed with a diagnostic code instead of silently freezing the value on mount.

## What `strictGuarantee` enforces

`strictGuarantee` is enabled by default in `@fictjs/vite-plugin` and `@fictjs/webpack-plugin`, and forced on in production builds (`NODE_ENV=production`).

Key fail-closed checks:

| Code                    | What it catches                                                                                                                                              | Recommended fix                                                                                                         |
| ----------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------ | ----------------------------------------------------------------------------------------------------------------------- |
| `FICT-R006`             | Reactive setup snapshots that cannot stay live — including cross-module reactive reader calls (`const v = readCount()`) or unsupported reactive control flow | Read inside JSX, `$memo(() => ...)`, or `$effect(() => ...)`, or opt into a one-time snapshot with `untrack(() => ...)` |
| `FICT-R005`             | Reactive values read only after an `await` or inside an untracked async continuation                                                                         | Read inputs before `await`, or model the async result with `$async` / `resource`                                        |
| `FICT-S002`             | Passing a `$state` object into a boundary that would mutate or capture a stale snapshot                                                                      | Use `$store` for shared deep mutation, or pass a value/getter explicitly                                                |
| `FICT-P001`–`FICT-P005` | Unsupported prop destructuring or opaque third-party prop spreads                                                                                            | Use simple prop destructuring or explicit prop forwarding                                                               |
| `FICT-J002`             | `.map()` rendering JSX without a `key` prop                                                                                                                  | Add a stable domain `key={item.id}`                                                                                     |

## Cross-module boundaries (Metadata Schema v3)

Schema 3 metadata marks functions that the compiler can identify as synchronous reactive readers. In the example below, `readCount` calls a signal. With that metadata available, the compiler reports `FICT-R006` if a component captures its result once in setup and renders the stale value.

```ts
// counter.ts
import { createSignal } from 'fict/advanced'

const count = createSignal(0)
export const readCount = () => count()
export function increment() {
  count(count() + 1)
}
```

```tsx
// App.tsx
import { $memo, untrack } from 'fict'
import { increment, readCount } from './counter'

export function App() {
  // ❌ Fails closed with FICT-R006 instead of silently freezing:
  // const value = readCount()

  // ✅ Reactive read in JSX, $memo, or $effect:
  const live = $memo(() => readCount())

  // ✅ Explicit one-time snapshot when intended:
  const initial = untrack(() => readCount())

  return (
    <div>
      <button onClick={increment}>Increment</button>
      <span>{live()}</span>
      <span>{readCount()}</span>
      <span>{initial}</span>
    </div>
  )
}
```

The compiler follows named and default exports, static aliases, known namespace members, and simple synchronous wrappers. It also recognizes reader functions returned by hooks. For example, a hook can return both a reader and a button handler. Destructuring those functions preserves their identities. Calling the reader during setup can capture an outdated value.

Dynamic property selection, callbacks invoked by unknown code, and reads after `await` can fall outside this analysis. A package that ships only schema 1 or 2 metadata cannot describe a reader. Keep live reads inside JSX, `$memo`, or `$effect` even when compilation produces no diagnostic.

## Publishing third-party Fict hook libraries

Enable `library: true` in `@fictjs/vite-plugin` and ship the generated metadata files with the package manifest. Vite and Webpack consumers in this checkout select `fict.exportsV3`, then `fict.exportsV2`, then `fict.exports` for each public subpath. The package root can also use `fict.metadata`. See [Third-party library metadata](https://github.com/fictjs/fict/blob/main/docs/third-party-libraries.md).

For the full list of diagnostic codes and rewrites, see the [Diagnostic Codes](https://github.com/fictjs/fict/blob/main/docs/diagnostic-codes.md) and [Strict Guarantee Cookbook](https://github.com/fictjs/fict/blob/main/docs/strict-guarantee-cookbook.md) in the repository.
