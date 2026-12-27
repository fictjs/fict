# Store API

Fict has one user-facing deep store API: `$store` from `fict`.

`createStore` exists in `@fictjs/runtime/internal` for compiler output,
resumable state restoration, and first-party runtime internals. Application
and library code should not import it.

## Public Model: `$store`

Use `$store` when state is a nested object or array and direct deep mutation is
the intended update style.

```tsx
import { $store } from 'fict'

const session = $store({
  user: { name: 'Ada' },
  flags: { compact: false },
})

session.user.name = 'Grace'
session.flags.compact = true
```

Reads are tracked at the path/property level. Components that read
`session.user.name` do not need to re-run when `session.flags.compact` changes.

## Collections, dates and class instances

Plain records and arrays support nested tracking. A `Map`, `Set`, `Date` or class
instance keeps its original identity so its methods can access internal slots
and private fields. Passing one directly to `$store` returns it unchanged.

When a component reads `session.roles.has('editor')`, it subscribes to the
`roles` property. Mutating the set in place will not notify that component.
Replace the property to publish a change.

```ts
const session = $store({ roles: new Set(['reader']) })
session.roles = new Set(session.roles).add('editor')
```

For per-key subscriptions, store a plain record and update individual keys.

```ts
const roles = $store<Record<string, boolean>>({})
roles.editor = true
```

## Object identity

For a plain object in a store array, `rows[0]` returns a proxy. Searching
with `rows.indexOf(original)` can return `-1` even when that original object
was used to initialize the array. Compare a stable ID across data sources,
or use the same proxy for both sides of a reference comparison. This also
applies to keys in an external `WeakMap`. See the
[identity example](../packages/docs-site/docs/api/store.md#identity).

## `$state` vs `$store`

| Use case                  | API                     | Update style                   |
| ------------------------- | ----------------------- | ------------------------------ |
| Local primitive state     | `$state`                | `count++`, `count = next`      |
| Local shallow objects     | `$state`                | immutable reassignment         |
| Shared nested objects     | `$store`                | direct property/array mutation |
| Records with dynamic keys | `$store`                | runtime path tracking          |
| Library-level primitives  | advanced `createSignal` | explicit getter/setter         |

Do not switch one object back and forth between `$state` immutable updates and
`$store` deep mutation. Pick one ownership model for that object.

## Internal Model: `createStore`

`createStore` returns `[store, setStore]` and includes reconciliation helpers
needed by runtime internals such as resume snapshot restoration. It is exported
only through internal subpaths so generated code can resolve a stable compiler
ABI.

The internal helper is not a second application store API:

- it may change implementation details in minor or patch releases;
- documentation and examples should not teach it to users;
- user code should import `$store` from `fict` instead.

If a library needs a deep reactive object as part of its public API, expose a
`$store` value or accept a user-provided `$store` object instead of re-exporting
`createStore`.
