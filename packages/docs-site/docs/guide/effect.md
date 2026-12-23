---
type: feature-spec
title: Reactive effects
description: Synchronize reactive values with external systems using $effect and deterministic cleanup.
owner: NEEDS_OWNER
status: proposed
tags: [guide, reactivity, lifecycle]
---

# Reactive Effects

`$effect` runs a synchronous callback, tracks reactive values read during that callback, and re-runs it when those dependencies change. It first runs when the component's DOM is mounted, and every re-run happens after the DOM shows the change.

```tsx
function Page() {
  let title = $state('Dashboard')

  $effect(() => {
    document.title = title
  })

  return <input value={title} onInput={event => (title = event.currentTarget.value)} />
}
```

Use effects to synchronize with browser APIs, timers, subscriptions, logging, or imperative libraries. Compute display values with normal expressions instead.

## Elements

Refs are set when an effect runs, so it can measure or change elements:

```tsx
import { createRef } from 'fict'

function Bar({ value }: { value: number }) {
  const bar = createRef<HTMLDivElement>()

  $effect(() => {
    bar.current!.animate([{ opacity: 0.4 }, { opacity: 1 }], { duration: value * 10 })
  })

  return <div ref={bar} style={{ width: `${value}%` }} />
}
```

If state decides whether the element is rendered, read that state first. An effect that returns before it reads any state is not run again:

```tsx
$effect(() => {
  if (!open || !panel.current) return
  panel.current.scrollTop = offset
})

return <div>{open && <div ref={panel} />}</div>
```

## Cleanup

Return a function to stop work created by the current run. Cleanup executes before the effect re-runs and again when its owner is destroyed.

```tsx
import { createSignal } from 'fict/advanced'

function Clock() {
  const now = createSignal(Date.now())

  $effect(() => {
    const timer = window.setInterval(() => {
      now(Date.now())
    }, 1_000)

    return () => window.clearInterval(timer)
  })

  return <time>{now()}</time>
}
```

A cleanup reads what its effect read as that run saw it. In this example `leave` gets the room that was joined, also when the change that replaces `room` removes the component:

```tsx
import { join, leave } from './chat'

function Presence({ room }: { room: string }) {
  $effect(() => {
    join(room)
    return () => leave(room)
  })

  return <p>In {room}</p>
}
```

A value that only the cleanup reads can be newer. Copy it into a local of the effect if the cleanup needs the value of that run.

The runtime also supports `onCleanup(fn)` inside low-level `createEffect` utilities. Returning cleanup from `$effect` is usually clearer in components.

## Placement and tracking

Place `$effect` at module top level or the immediate top level of a component. Conditional, looped, or nested `$effect` calls are compile errors.

Only synchronous reads establish dependencies. An `async` effect callback returns a Promise instead of cleanup and is rejected by the public type contract. A callback that runs later, for example in `.then(...)`, may write state. What only that callback reads is not tracked, so the compiler reports it as `FICT-R005`; read the state into a local before the call. For request results that update UI, cancellation, cache keys, and Suspense, use [`resource`](/api/resource). Library integrations that require manual Promise control should use explicit accessors such as `createSignal`; see [Async Work](/guide/async).

## Avoid write cycles

An effect that writes state it has read runs again, so its last run has seen the final state. Return after the write if the rest of the effect should wait for that run:

```tsx
$effect(() => {
  if (page > lastPage) {
    page = lastPage
    return
  }
  loadPage(page)
})
```

An effect that changes the state in every run schedules itself indefinitely:

```tsx
// Avoid
$effect(() => {
  count = count + 1
})
```

Use a derived expression, an event handler, `untrack`, or a guarded comparison depending on the intended data flow. A value that JSX shows belongs in a derived expression: what an effect writes in its first run appears only after the mount. Fict's cycle protection reports runaway reactive updates in development.

See the complete [`$effect` API contract](/api/effect).

## Verification

- Macro contract: `packages/fict/src/index.ts`.
- Runtime effect and cleanup: `packages/runtime/src/effect.ts` and `packages/runtime/src/lifecycle.ts`.
- Placement rules: `docs/compiler-spec.md`.
- Repository check: `pnpm --filter @fictjs/runtime test && pnpm --filter fict-docs-site build`.
