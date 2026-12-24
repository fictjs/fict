---
type: contract
title: $effect
description: Public compiler-macro contract for tracked effects and cleanup.
owner: NEEDS_OWNER
status: proposed
tags: [api, effect, compiler]
---

# `$effect`

Registers a compiler-managed side effect that starts after the component mounts and re-runs when a synchronously read reactive dependency changes.

```ts
function $effect(fn: () => void | (() => void)): void
```

```tsx
import { $effect } from 'fict'

function Title({ name }: { name: string }) {
  $effect(() => {
    document.title = name
    return () => {
      document.title = ''
    }
  })

  return <h1>{name}</h1>
}
```

## Timing contract

- The first run starts after the DOM of the component is mounted and its refs are set. Effects and `onMount` callbacks run in source order, after those of child components.
- A change re-runs the effect after all DOM bindings of that change, in the same flush.
- On the client, an effect's writes update the DOM and refs before the next effect runs, including during mount. The initial DOM and synchronous server HTML reflect setup values.
- Effects of suspended content start when the content is shown.
- An effect at module top level starts immediately.
- Effects also run during server rendering, like `onMount`.

```tsx
import { $effect, createRef } from 'fict'

function Log({ lines }: { lines: string[] }) {
  const list = createRef<HTMLUListElement>()

  $effect(() => {
    // The row for the latest line is in the list already.
    list.current!.scrollTop = lines.length * 20
  })

  return (
    <ul ref={list}>
      {lines.map(line => (
        <li key={line}>{line}</li>
      ))}
    </ul>
  )
}
```

When state decides whether the element of a ref is rendered, read that state before the element: `if (!open || !panel.current) return`. A run that only finds no element reads no state, so nothing would re-run it when the element appears. The compiler reports this as `FICT-R005`.

## Callback contract

The callback runs synchronously. Reactive reads performed during that run become dependencies. It may return a cleanup function.

If the callback writes state that it has read, the effect runs again, until a run leaves that state unchanged.

Cleanup runs:

1. before a dependency-triggered re-execution; and
2. when the owning root is destroyed.

Cleanup undoes what a run did. State, props and derived values that the effect read still have the values that the run saw, even if one change executes the effect twice or destroys its owner. Everything else has the value from before the change on re-execution, and the current value on destruction. Properties of a `$store` always have their current value.

An `async` function returns a Promise and therefore does not satisfy the effect callback contract. Read dependencies synchronously, launch async work, and return synchronous cancellation cleanup.

## Placement contract

`$effect` may appear at module top level or the immediate top level of a component. Conditional, looped, or nested calls are compile errors because their ownership and ordering would be ambiguous.

## Error behavior

Errors and suspension tokens are routed to the nearest corresponding component boundary. Unhandled errors escape through the scheduler or the operation that triggered the effect. Cleanup failures do not leave the effect subscribed.

## Lower-level alternative

`createEffect` from the runtime is available to library code and returns an explicit disposer. It calls its callback immediately, during setup and before the elements of the component exist, and re-runs it together with the DOM bindings:

```ts
import { createEffect } from 'fict'

const dispose = createEffect(() => {
  // tracked synchronous work
})

dispose()
```

Application components should normally prefer the compiler macro.

## Verification

- Macro declaration: `packages/fict/src/index.ts`.
- Managed runtime effect: `packages/runtime/src/effect.ts`.
- Cleanup ownership: `packages/runtime/src/lifecycle.ts`.
- Timing tests: `packages/runtime/test/post-effect.test.ts` and `scripts/native-compiler-effect-timing.test.mjs`.
- Repository check: `pnpm --filter @fictjs/runtime test && pnpm --filter fict test`.
