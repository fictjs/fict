---
type: contract
title: resource
description: Async data contract for cancellation, caching, mutation, and optional Suspense.
owner: NEEDS_OWNER
status: proposed
tags: [api, async, cache, suspense]
---

# `resource`

Creates a keyed async data resource with reactive status, request cancellation, race protection, caching, optimistic mutation, and optional Suspense.

```ts
function resource<T, Args = void>(
  fetcher: (ctx: { signal: AbortSignal }, args: Args) => Promise<T>,
): Resource<T, Args>

function resource<T, Args = void>(options: ResourceOptions<T, Args>): Resource<T, Args>
```

Import it from the async entry point:

```tsx
import { resource } from 'fict/plus'
```

## Reactive inputs

A compiled `records.read({ resource: props.name, id: props.id })` follows both props.
The same rules apply to a string literal such as `records['read'](props.id)`.
When the inputs change, the existing view switches to the matching cache entry.
Loading, data and error then describe that entry. The fetcher receives the argument
snapshot used to select its key.

For a local resource whose method cannot be replaced, `const read = records.read`
and `const { read } = records` can also follow the key. Optional calls such as
`records?.read(key)` and `records.read?.(key)` keep their short-circuit behavior.
With `const field = 'read'`, the compiler also recognizes `records[field](key)`.

An immutable resource can be imported directly or through a barrel. Call
`records.read(key)` on the imported resource so the runtime can check for a
replacement. When the resource may be absent, check for it before calling
`.read`. A method name chosen at runtime has no guaranteed resource contract.

For a resource with no input, `const health = service.read()` starts the request
during setup, even if the UI only reads `health.data` after a click.

Expressions such as `users.read(id + 1)`, `users.read(selected ?? first)`,
`search.read(toQuery(filters))` and `search.read({ ...filters, page })` follow their
reactive inputs. A calculation can run again when an input changes. Keep it free
of side effects. Strict builds report `FICT-R006` for writes such as `users.read(id++)`.
Use `users.read(untrack(() => id))` to keep the first ID.

A local helper can read an imported store or a store passed to a hook.
For example, `const nextPage = () => state.page + 1` followed by
`users.read(nextPage())` follows changes to `state.page`. Keep the read in
the calculation. A number copied from an ordinary hook parameter before
the request can already be a snapshot.

A mutable ordinary variable or a getter on an ordinary object is evaluated
at the `read` call. A refresh reuses that value. A plain object argument is
evaluated field by field. In `{ id: props.id, token: config.token }`, the ID stays
live and the ordinary token getter runs once. Arrays and objects with spreads,
computed keys, methods or accessors are evaluated as a whole when an input changes.

Inside a hook, `const alias = state` still refers to the same store.
In `users.read({ page: alias.page, first: untrack(() => state.page) })`
only `first` keeps its initial value.

An immutable named data object used by `read` follows the same field rules when its
fields are plain reads. For example, `const args = { id: props.id, token: config.token }`
captures the ordinary token when the object is first evaluated. Passing `args` or a const
alias to `read` keeps the ID live across refreshes and prop changes.

Pass `reactive(() => computeArgs())` when the compiler cannot see that a function reads
state, for example because it is in another module. The runtime tracks what it reads.
Keep the getter free of side effects. Writing an input in the getter can make it run again.
Calling `reactive(get)` marks the function itself. When `const alias = get`,
`users.read(alias)` also uses the getter. Mark it before the request on every path.

Passing an ordinary function as data preserves its identity for the fetcher.
For example, `users.read(() => id)` passes a function, so changing `id` does
not start another request. A strict build reports `FICT-R005` when the UI
depends on that result. Use `users.read(id)` to follow the ID.

The resource can come from a prop, a context, an object or a function. For example,
`const user = props.users.read(reactive(() => id))` keeps both `user.loading` and
`user.data` live, even if the component returns early while loading. An explicit
getter subscribes the resource. An effect that also needs to run when the ID
changes must read the ID itself.

JSX can read a request directly, as in `<h1>{users.read(id).data?.name}</h1>`. It evaluates
the expression again when the data arrives. Read the request in setup when its argument is
different each time, such as `Date.now()` or a new function. A strict build reports
`FICT-R006` for `users.read(() => 42).data` because each new function is a different
key. Store the view first, then read `view.data`.

## Basic use

```tsx
import { resource } from 'fict/plus'
import { reactive } from 'fict/advanced'

interface User {
  id: string
  name: string
}

const users = resource<User, string>(({ signal }, id) =>
  fetch(`/api/users/${id}`, { signal }).then(response => {
    if (!response.ok) throw new Error(`HTTP ${response.status}`)
    return response.json() as Promise<User>
  }),
)

function UserProfile({ id }: { id: string }) {
  const user = users.read(reactive(() => id))

  if (user.loading) return <p>Loading…</p>
  if (user.error) return <button onClick={user.refresh}>Retry</button>
  return <h1>{user.data?.name}</h1>
}
```

Pass static arguments directly. Wrap a changing accessor with `reactive` so `resource` can distinguish it from an ordinary function value.

## `ResourceResult<T>`

```ts
interface ResourceResult<T> {
  readonly data: T | undefined
  readonly loading: boolean
  readonly error: unknown
  refresh(): void
}
```

The fields are live getters. While stale-while-revalidate is fetching, cached data stays visible and `loading` stays false. A terminal fetch error sets `error`, clears `loading`, and clears `data`. `refresh()` invalidates the active entry and schedules a new fetch.

## Options

```ts
interface ResourceOptions<T, Args> {
  fetch: (ctx: { signal: AbortSignal }, args: Args) => Promise<T>
  key?: ((args: Args) => unknown) | NonNullable<unknown> | null | undefined
  suspense?: boolean
  reset?: unknown | (() => unknown)
  cache?: ResourceCacheOptions
}
```

- `key` selects a cache entry. When two reads share a custom key, a change to
  plain-data arguments still starts a fresh request, even if you edited the same
  object in place. Equal plain-data arguments reuse the current request.
- `suspense` makes `data` throw a Suspense token while the initial value is pending.
- `reset` clears the current value when its static value or explicitly reactive getter changes.
- The fetcher's `AbortSignal` is aborted when superseded work must be cancelled.

For TypeScript to infer the parameter of `key`, put the typed fetcher first.
You can also specify `resource<User, number>({...})` to write the options in either order.

```ts
const labels = resource({
  fetch: async (_, id: number) => String(id),
  key: id => id.toFixed(),
})
```

## Cache options

```ts
interface ResourceCacheOptions {
  mode?: 'memory' | 'none'
  scope?: 'request' | 'shared'
  ttlMs?: number
  staleWhileRevalidate?: boolean
  cacheErrors?: boolean
  maxEntries?: number
}
```

Defaults are memory caching, request-scoped SSR entries, infinite TTL, no stale-while-revalidate, no cached errors, and at most 256 entries. In the browser, memory caching is scoped to the resource instance. Use `scope: 'shared'` during SSR only for data that is safe to share across requests.

With `mode: 'none'`, active readers and Suspense retries can share work.
An optimistic write updates live readers. Once the last reader or pending
prefetch leaves, the next read starts without a cached value.

## Resource methods

```ts
interface Resource<T, Args> {
  read(args: Args | (() => Args)): ResourceResult<T>
  invalidate(key?: unknown): void
  prefetch(args: Args, keyOverride?: unknown): void
  mutate(
    args: Args | (() => Args),
    value: T | ((previous: T | undefined) => T),
    options?: { key?: unknown; revalidate?: boolean },
  ): void
}
```

- `invalidate()` aborts and removes all entries. Passing a key limits it to that
  entry, including `invalidate(undefined)` for the `undefined` key.
- `prefetch()` starts missing work without suspending the caller. It shares a
  pending request for the same key. Once that request settles, prefetch uses
  the same arguments, reset token, expiry and error caching rules as `read()`.
- `mutate()` writes an optimistic cached value and cancels obsolete in-flight work. Set `revalidate: true` to fetch again.

## Suspense

```tsx
import { ErrorBoundary, Suspense } from 'fict'
import { reactive } from 'fict/advanced'
import { resource } from 'fict/plus'

const profile = resource({
  fetch: ({ signal }, id: string) => loadProfile(id, signal),
  suspense: true,
})

function Profile({ id }: { id: string }) {
  const result = profile.read(reactive(() => id))
  return <h1>{result.data?.name}</h1>
}

function App() {
  return (
    <ErrorBoundary fallback={error => <p>Failed: {String(error)}</p>}>
      <Suspense fallback={<p>Loading…</p>}>
        <Profile id="42" />
      </Suspense>
    </ErrorBoundary>
  )
}
```

## Verification

- Types and implementation: `packages/fict/src/resource.ts`.
- Suspense boundary: `packages/runtime/src/suspense.ts`.
- Behavioral coverage: `packages/fict/test/resource.test.ts` and `packages/fict/test/compiler-integration.test.ts`.
- Repository check: `pnpm --filter fict test`.
