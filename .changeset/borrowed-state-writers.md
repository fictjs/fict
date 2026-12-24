---
'@fictjs/compiler': patch
---

Report in-place edits of shallow state through aliases of built-in methods and through `Reflect.apply`. For example, `const push = Array.prototype.push` followed by `push.call(rows, item)` now reports `FICT-M` just like `rows.push(item)`.
