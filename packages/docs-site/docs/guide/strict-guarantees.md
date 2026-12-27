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

When a module exports a function or custom hook that reads reactive state (`createSignal`, `$store`, `createMemo`, or another reactive reader), Fict records it in module metadata (`exportsV3`):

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

## Publishing third-party Fict hook libraries

Libraries that export custom Fict hooks or reactive readers enable `library: true` in `@fictjs/vite-plugin` so build output emits `*.fict.meta.json` and populates `package.json#fict.metadata` or `package.json#fict.exports`. Downstream apps consume that metadata automatically without extra configuration.

For the full list of diagnostic codes and rewrites, see the [Diagnostic Codes](https://github.com/fictjs/fict/blob/main/docs/diagnostic-codes.md) and [Strict Guarantee Cookbook](https://github.com/fictjs/fict/blob/main/docs/strict-guarantee-cookbook.md) in the repository.
