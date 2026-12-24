---
'@fictjs/compiler': patch
---

Keep resource inputs such as `users.read(id + 1)`, `search.read(toQuery(filters))`, arrays, and object spreads live in components and hooks. A plain object literal tracks each field separately, so changing the ID in `{ id: toKey(id), at: Date.now() }` keeps the original timestamp.

Strict builds report `FICT-R006` when following a changing argument would repeat a write. Use `untrack(() => value)` for an intentional snapshot.
