---
type: contract
title: $store
description: Public deep-reactive proxy contract for shared plain objects and arrays.
owner: Fict maintainers
status: active
tags: [api, store, reactivity]
---

# `$store`

Creates a deep-reactive proxy for a plain record or array.

```ts
function $store<T extends object>(initialValue: T): T
```

```tsx
import { $store } from 'fict'

const session = $store({
  user: { name: 'Ada', roles: ['admin'] },
  online: true,
})

session.user.name = 'Grace'
session.user.roles.push('editor')
```

## Reactivity contract

The proxy tracks value reads at property-path granularity. It also tracks shape operations, including array length, key enumeration, the `in` operator, deletion, and property descriptor changes.

Direct mutation through the returned proxy publishes updates:

```tsx
session.online = false
session.user.roles.splice(0, 1)
```

Mutating the original raw object bypasses notification and is unsupported.

## Supported values

Arrays, normal plain objects, and null-prototype records are wrapped recursively. Class instances and branded platform objects such as `Date`, `Map`, `Set`, DOM nodes, and `AbortController` remain opaque so their internal slots and private fields keep the correct receiver.

Passing an opaque value directly to `$store` returns the original instance. Inside a store, reading an opaque property subscribes to its replacement. Calling `Map.set`, `Set.add`, `Date.setTime`, or a method that changes a private field leaves that subscription untouched.

```ts
const model = $store({
  scores: new Map([['Ada', 1]]),
  lastUpdated: new Date(0),
})

// A consumer reading model.scores.get('Ada') updates on replacement.
model.scores = new Map(model.scores).set('Ada', 2)
model.lastUpdated = new Date()
```

For independent updates to string keys, use a plain record such as `$store<Record<string, number>>({})` and assign each key through its proxy.

Functions are returned with the store proxy as their receiver, and their identity is preserved until the property changes.

## Identity

- Passing an existing store proxy to `$store` returns the same proxy.
- Re-wrapping the same raw object returns its cached proxy.
- Nested wrappable objects are proxied lazily when read.

An array lookup by reference uses the identity of the value you read from the store. Use a stable ID when comparing store rows with records from an API.

```ts
const raw = { id: 42 }
const state = $store({ rows: [raw] })
const row = state.rows[0]!
state.rows.indexOf(raw) // -1
state.rows.indexOf(row) // 0
state.rows.findIndex(item => item.id === raw.id) // 0
```

Use the same reference for both writes and reads in an external `WeakMap`. A cache entry keyed by `raw` will miss for `row`. An entry keyed by `row` can also be read with `$store(raw)`.

## Scope

Unlike `$state`, `$store` may be called at module scope for shared state. Keep stores domain-focused and avoid sharing request-specific server state across SSR requests unless the application creates it per request.

## `$state` comparison

| Behavior            | `$state`                | `$store`        |
| ------------------- | ----------------------- | --------------- |
| Component ownership | Required                | Optional        |
| Nested tracking     | Whole value             | Property path   |
| Update style        | Replace value           | Direct mutation |
| Runtime mechanism   | Compiler-lowered signal | Proxy           |
