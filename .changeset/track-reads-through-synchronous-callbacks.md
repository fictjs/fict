---
'@fictjs/compiler': patch
---

Keep derived values and branch tests reactive when a synchronous callback reads state. Callbacks passed to `find`, `findLast`, `sort`, `toSorted`, `flatMap`, `forEach`, `Array.from`, string `replace` and similar hosts are followed, and so are captured derived values, `$memo` results, stores and hook results. When the compiler cannot follow a callback, it now treats every reactive binding the callback reads as a dependency instead of freezing the value at its first render.
