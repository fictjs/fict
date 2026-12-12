---
'@fictjs/compiler': patch
---

Keep local property reads valid when the only reactive write lies behind an unreachable branch. Check constant guards and decisive synchronous callback inputs without assuming a predicate returns on every path.
