---
'@fictjs/compiler': patch
---

Limit the work needed to follow branching chains of local return values. If the compiler cannot complete that analysis within its existing projection budget, it stops with `FICT-PASS-BUDGET`.
