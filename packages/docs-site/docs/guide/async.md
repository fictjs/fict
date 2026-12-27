---
type: feature-spec
title: Async work
description: Run asynchronous work without losing reactive dependencies, cleanup, or request ordering.
owner: Fict maintainers
status: active
tags: [guide, async, resource]
---

# Async Work

Reactive dependency collection is synchronous. Reads before the first `await` can be tracked; reads after it occur outside the active effect. Fict provides `$async` for component-owned async derivations and `resource` for shared cached requests.

## Use `$async` for component-owned async derivations

`$async` creates an owned async node that captures reactive inputs synchronously, aborts obsolete requests automatically, and integrates directly with `Suspense` and `ErrorBoundary`:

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
    <ErrorBoundary resetKeys={userId} fallback={err => <p>{String(err)}</p>}>
      <Suspense fallback={<p>Loading…</p>}>
        <h1>{user.name}</h1>
      </Suspense>
    </ErrorBoundary>
  )
}
```

## Use `resource` for cached, shared request state

`resource` from `fict/plus` adds caching, TTL, stale-while-revalidate, race protection, `prefetch`, `mutate`, `invalidate`, and optional `Suspense` integration. In compiled Fict components, passing reactive arguments directly to `resource.read(...)` stays live automatically:

```tsx
import { resource } from 'fict/plus'

interface User {
  id: string
  name: string
}

const users = resource<User, { id: string }>(({ signal }, { id }) =>
  fetch(`/api/users/${id}`, { signal }).then(response => {
    if (!response.ok) throw new Error(`HTTP ${response.status}`)
    return response.json() as Promise<User>
  }),
)

function UserProfile({ id }: { id: string }) {
  const user = users.read({ id })

  if (user.loading) return <p>Loading…</p>
  if (user.error) return <button onClick={user.refresh}>Try again</button>
  return <h1>{user.data?.name}</h1>
}
```

In non-compiled modules (or when calling `resource.read` through a custom wrapper), pass `reactive(() => args)` from `fict/advanced` explicitly. Static arguments can always be passed directly.

## Manual asynchronous effects

Use explicit runtime accessors when a library integration genuinely needs manual Promise control:

```tsx
import { createEffect } from 'fict'
import { createSignal } from 'fict/advanced'

interface Preferences {
  theme: 'light' | 'dark'
}

export function createPreferencesSync(initial: Preferences) {
  const preferences = createSignal(initial)

  const dispose = createEffect(() => {
    const snapshot = preferences()
    const controller = new AbortController()

    void persistPreferences(snapshot, controller.signal).catch(error => {
      if (!controller.signal.aborted) reportError(error)
    })

    return () => controller.abort()
  })

  return { preferences, dispose }
}
```

The synchronous `preferences()` read is tracked. Cleanup aborts obsolete work before the next effect run, and the returned disposer allows an owner to stop the integration. The asynchronous callback uses only `controller`, which the run created before. A reactive value that only such a late callback reads is not tracked, and the compiler reports that for component state as `FICT-R005`. Model UI-facing async results with `resource` whenever possible.

## Async transitions

Call `useTransition` in a component or custom hook. The pending accessor stays true until the promise returned by the callback settles.

```tsx
import { $state, useTransition } from 'fict'

export function SaveButton(props: { saveDraft: () => Promise<void> }) {
  const [isPending, start] = useTransition()
  let failed = $state(false)

  function save() {
    failed = false
    start(async () => {
      try {
        await props.saveDraft()
      } catch {
        failed = true
      }
    })
  }

  return (
    <button disabled={isPending()} onClick={save}>
      {isPending() ? 'Saving…' : failed ? 'Retry' : 'Save'}
    </button>
  )
}
```

The transition schedules reactive updates at low priority. CPU-heavy synchronous JavaScript still runs on the main thread.

## Error handling

- Handle expected request errors through `resource.error` or local Promise rejection handling.
- Use `ErrorBoundary` for render/effect failures that should replace a subtree.
- Use `Suspense` with `resource({ suspense: true })` for declarative pending UI.
- Never leave a fire-and-forget Promise without an explicit rejection path.

Read the full [`resource` contract](../api/resource.md) for cache and SSR behavior.
