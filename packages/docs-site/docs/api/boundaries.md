---
type: api-reference
title: Suspense & ErrorBoundary
description: Declarative loading and error boundaries for async graphs, lazy components, and render/effect failures.
owner: Fict maintainers
status: active
tags: [api, suspense, error-boundary]
---

# `Suspense` & `ErrorBoundary`

`Suspense` and `ErrorBoundary` are built-in boundary components exported from `fict`.

## `Suspense`

Displays `fallback` while descendant async reads (`$async`, `resource({ suspense: true })`, or `lazy()`) are pending.

```tsx
import { Suspense } from 'fict'

export function Page() {
  return (
    <Suspense
      fallback={<p>Loading content…</p>}
      onResolve={() => console.log('resolved')}
      onReject={err => console.error(err)}
    >
      <AsyncContent />
    </Suspense>
  )
}
```

### Props

| Prop        | Type                                        | Description                                                               |
| ----------- | ------------------------------------------- | ------------------------------------------------------------------------- |
| `fallback`  | `FictNode \| ((err?: unknown) => FictNode)` | UI rendered while any descendant token is pending                         |
| `onResolve` | `() => void`                                | Called once when all pending work in the current epoch settles            |
| `onReject`  | `(err: unknown) => void`                    | Called when a pending token rejects before propagating to `ErrorBoundary` |
| `resetKeys` | `unknown \| (() => unknown)`                | When changed, resets the boundary epoch and re-renders children           |

## `ErrorBoundary`

Catches synchronous render errors, event-handler errors inside the boundary subtree, and rejected async reads from `$async` or `resource({ suspense: true })`.

```tsx
import { ErrorBoundary } from 'fict'

export function SafePanel({ recordId }: { recordId: string }) {
  return (
    <ErrorBoundary
      resetKeys={recordId}
      onError={err => console.error(err)}
      fallback={(err, reset) => (
        <div role="alert">
          <p>{err instanceof Error ? err.message : String(err)}</p>
          <button onClick={reset}>Retry</button>
        </div>
      )}
    >
      <Panel recordId={recordId} />
    </ErrorBoundary>
  )
}
```

### Props

| Prop        | Type                                                          | Description                                                                          |
| ----------- | ------------------------------------------------------------- | ------------------------------------------------------------------------------------ |
| `fallback`  | `FictNode \| ((err: unknown, reset: () => void) => FictNode)` | Static node or render function receiving the caught error and a `reset` callback     |
| `onError`   | `(err: unknown) => void`                                      | Side-effect hook called outside the component render phase when an error is caught   |
| `resetKeys` | `unknown \| (() => unknown)`                                  | Value or reactive expression whose change clears the fallback and re-mounts children |

## Nesting order

Wrap `ErrorBoundary` around `Suspense` so rejected async requests are caught cleanly while loading states stay inside the error boundary:

```tsx
<ErrorBoundary resetKeys={id} fallback={(err, reset) => <ErrorView error={err} onRetry={reset} />}>
  <Suspense fallback={<Spinner />}>
    <Details id={id} />
  </Suspense>
</ErrorBoundary>
```

## `createSuspenseToken`

For custom async integrations, `createSuspenseToken()` from `fict` returns `{ token, resolve, reject }` so a custom producer can integrate with `Suspense`.
