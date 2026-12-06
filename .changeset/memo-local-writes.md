---
'@fictjs/compiler': patch
---

Stop reporting `FICT-M003` for writes to bindings a `$memo` declares itself. A loop may now update a local accumulator (`let sum = 0; for (const item of items) sum += item`) and fill a `const` array or object literal created in the memo with `push`, `out[i] = value` or `acc.total++`. Writes to outer variables, state, or nested values of such a local are still reported.
