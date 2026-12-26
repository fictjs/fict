---
'@fictjs/compiler': patch
---

Bound the analysis of recursive calls that walk several branches of an object. A recursive helper no longer makes unrelated calls expose their arguments. If distinct calls still generate too many paths, the compiler reports `FICT-PASS-BUDGET` before emitting code.
