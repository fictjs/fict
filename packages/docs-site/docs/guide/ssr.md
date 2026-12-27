---
type: guide
title: SSR & Hydration
description: Server-render Fict applications with string rendering, streaming Suspense, and client hydration.
owner: Fict maintainers
status: active
tags: [guide, ssr, hydration, streaming]
---

# SSR & Hydration

`@fictjs/ssr` provides synchronous string rendering and shell-first streaming with `Suspense` boundary patching. Client applications attach reactivity to server HTML using `hydrate` from `fict`.

## Install

```bash
npm install @fictjs/ssr
```

Keep `@fictjs/ssr` aligned with your `fict` / `@fictjs/runtime` major and peer range.

## String rendering and client hydration

```tsx
// entry-server.tsx
import { renderToString } from '@fictjs/ssr'
import { App } from './App'

export function renderPage() {
  return renderToString(() => <App />)
}
```

```tsx
// entry-client.tsx
import { hydrate } from 'fict'
import { App } from './App'

hydrate(() => <App />, document.getElementById('app')!)
```

`hydrate` claims matching server-rendered DOM nodes in place without recreating them and repairs mismatches automatically (or throws when `strictHydration: true` is passed).

Client-only (CSR) builds that import only `render` never bundle `hydrate` or SSR marker/serialization code.

## Streaming SSR with `Suspense`

For async pages, `renderToPipeableStream` flushes the initial shell immediately and streams out-of-order HTML patches as `Suspense` boundaries resolve:

```tsx
import { renderToPipeableStream } from '@fictjs/ssr'
import { App } from './App'

export async function handleRequest(res: NodeJS.WritableStream) {
  const { pipe, shellReady, allReady } = renderToPipeableStream(() => <App />, {
    mode: 'shell',
  })

  pipe(res)
  await shellReady
  await allReady
}
```

## Request isolation

`resource()` caches default to `scope: 'request'`, isolating cached responses per active SSR request so concurrent users never share private data. Opt into `scope: 'shared'` only for explicitly public data.

## Preview features

Resumable SSR (`resumable: true`), `renderToPartial` (`@fictjs/ssr/experimental`), and the resumable loader (`fict/experimental/loader`) are Preview APIs outside the Core 1.0 compatibility promise. See the [SSR / Resume Stability Contract](https://github.com/fictjs/fict/blob/main/docs/ssr-resume-stability-contract.md) for deployment details.
