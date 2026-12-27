---
type: api-reference
title: lazy
description: Code-split Fict components with Suspense loading, preloading, and retry support.
owner: Fict maintainers
status: active
tags: [api, lazy, code-splitting, suspense]
---

# `lazy`

`lazy` from `fict/plus` defers loading a component module until it is rendered and suspends the nearest `Suspense` boundary while the chunk loads.

```tsx
import { ErrorBoundary, Suspense } from 'fict'
import { lazy } from 'fict/plus'

const HeavyChart = lazy(() => import('./HeavyChart'))

export function Dashboard() {
  return (
    <ErrorBoundary fallback={(err, reset) => <button onClick={reset}>Retry chart</button>}>
      <Suspense fallback={<p>Loading chart…</p>}>
        <HeavyChart series="revenue" />
      </Suspense>
    </ErrorBoundary>
  )
}
```

## Signature

```ts
function lazy<TProps extends Record<string, unknown> = Record<string, unknown>>(
  loader: () => Promise<{ default: Component<TProps> } | Component<TProps>>,
  options?: LazyOptions,
): LazyComponent<TProps>
```

## Preloading and retrying

`lazy` attaches `.preload()` to start fetching a chunk early (for example on link hover) and retries cleanly when an enclosing `ErrorBoundary` resets:

```tsx
<button onMouseEnter={() => void HeavyChart.preload()} onClick={() => setTab('chart')}>
  Open chart
</button>
```

## Supported module shapes

The loader promise may resolve to either:

- an ES module namespace with a `default` component export (`() => import('./Chart')`), or
- a component function directly (`() => import('./Chart').then(m => m.Chart)`).
