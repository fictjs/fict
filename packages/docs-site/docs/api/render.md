---
type: api-reference
title: Rendering & Utilities
description: Core DOM entry points and reactive utilities exported from fict.
owner: Fict maintainers
status: active
tags: [api, render, hydrate, portal, batch, untrack]
---

# Rendering & Utilities

Core entry points and reactive helpers exported from `fict`.

## `render`

Mounts a Fict view into a DOM container, replacing its existing children, and returns a teardown function that disposes all owned effects and lifecycle callbacks.

```tsx
import { render } from 'fict'

const unmount = render(() => <App />, document.getElementById('app')!)

if (import.meta.hot) {
  import.meta.hot.dispose(unmount)
}
```

## `hydrate`

Attaches Fict reactivity to server-rendered HTML in `container` without recreating matching DOM nodes.

```tsx
import { hydrate } from 'fict'

const unmount = hydrate(() => <App />, document.getElementById('app')!, {
  onHydrationIssue(issue) {
    console.warn(issue.code, issue.message)
  },
})
```

| Option             | Type                              | Description                                       |
| ------------------ | --------------------------------- | ------------------------------------------------- |
| `onHydrationIssue` | `(issue: HydrationIssue) => void` | Invoked when server HTML mismatches client output |
| `strictHydration`  | `boolean`                         | Throw on mismatch instead of repairing in place   |

## `createPortal`

Mount the portal after the component reaches the DOM. Read `open` inside its render callback so the modal follows prop updates. The portal handle provides a disposer that `onMount` runs on teardown.

```tsx
import { createPortal, onMount, type FictNode } from 'fict'

export function Modal(props: { open: boolean; children: FictNode }) {
  onMount(() => {
    const portal = createPortal(
      () => (props.open ? <div class="modal">{props.children}</div> : null),
      document.body,
    )
    return portal.dispose
  })
  return null
}
```

## `createRef`

Creates a typed `{ current: T | null }` reference object for DOM elements:

```tsx
import { createRef, onMount } from 'fict'

export function AutoFocusInput() {
  const inputRef = createRef<HTMLInputElement>()
  onMount(() => inputRef.current?.focus())
  return <input ref={inputRef} />
}
```

## `batch` and `untrack`

- `batch(fn)` coalesces multiple synchronous state writes into a single flush.
- `untrack(fn)` reads reactive state without subscribing the enclosing effect or memo.

```tsx
import { batch, untrack } from 'fict'

batch(() => {
  firstName = 'Ada'
  lastName = 'Lovelace'
})

const snapshot = untrack(() => count)
```

## `$memo` / `createMemo`, `onCleanup`, `createRoot`, `mergeProps`

- **`$memo(fn)` / `createMemo(fn)`** — Explicit memoized accessor when you want a named memo node outside compiler auto-derivation.
- **`onCleanup(fn)`** — Registers cleanup inside the current effect or root.
- **`createRoot(fn)`** — Creates a standalone reactive ownership root returning `{ value, dispose }`.
- **`mergeProps(...sources)`** — Lazily merges prop objects while preserving reactive prop getters.
