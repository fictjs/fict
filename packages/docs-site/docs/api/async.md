---
type: api-reference
title: $async
description: Compiler-owned asynchronous derived values that integrate with Suspense, ErrorBoundary, and automatic cancellation.
owner: Fict maintainers
status: active
tags: [api, async, suspense]
---

# `$async`

`$async` is a compile-time macro imported from `fict` that declares an owned asynchronous derived value. It reads reactive inputs synchronously in its producer, cancels obsolete work on replacement or unmount, and exposes its resolved value directly to reactive bindings, derived expressions, `Suspense`, and `ErrorBoundary`.

```tsx
import { $async, $state, ErrorBoundary, Suspense } from 'fict'

async function fetchUser(id: number, signal: AbortSignal) {
  const response = await fetch(`/api/users/${id}`, { signal })
  if (!response.ok) throw new Error(`HTTP ${response.status}`)
  return (await response.json()) as { name: string }
}

export function UserProfile() {
  let userId = $state(1)
  const user = $async(({ signal }) => fetchUser(userId, signal))

  return (
    <section>
      <button onClick={() => userId++}>Next user</button>
      <ErrorBoundary resetKeys={userId} fallback={err => <p>{String(err)}</p>}>
        <Suspense fallback={<p>Loading…</p>}>
          <h2>{user.name}</h2>
        </Suspense>
      </ErrorBoundary>
    </section>
  )
}
```

## Signature

```ts
function $async<T extends Previous, Previous = T>(
  produce: (context: AsyncContext<Previous>) => T | PromiseLike<T> | AsyncIterable<T>,
): T

interface AsyncContext<Previous = unknown> {
  readonly signal: AbortSignal
  readonly previous: Previous | undefined
  readonly hasPrevious: boolean
}
```

## Behavior

- **Synchronous input capture:** Reactive reads before the first `await` are tracked automatically. When any tracked dependency changes, the previous `AbortSignal` is aborted and the producer runs again.
- **Suspense & ErrorBoundary propagation:** Reading an unresolved `$async` value inside JSX or an effect suspends the nearest `Suspense` boundary; rejections propagate to the nearest `ErrorBoundary`.
- **Async iterables:** Producers may return an `AsyncIterable<T>` to stream incremental values into the same reactive node.
- **No silent setup suspension:** Reading a pending `$async` value synchronously in component setup without a reactive consumer throws a clear diagnostic instead of leaving the component half-mounted.

## `$async` vs `resource` vs `createAsyncMemo`

| API               | Package         | Best for                                                                                             |
| ----------------- | --------------- | ---------------------------------------------------------------------------------------------------- |
| `$async`          | `fict`          | Component-owned async derivations that compose directly with JSX, `Suspense`, and `ErrorBoundary`    |
| `resource`        | `fict/plus`     | Shared/cached request state with TTL, stale-while-revalidate, `prefetch`, `mutate`, and `invalidate` |
| `createAsyncMemo` | `fict/advanced` | Low-level runtime primitive backing `$async`, for libraries or non-compiled modules                  |

See also the [Async Work guide](../guide/async.md), [`Suspense` & `ErrorBoundary`](./boundaries.md), and [`resource`](./resource.md).
