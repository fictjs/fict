---
'@fictjs/compiler': patch
---

Report `FICT-R006` when a scalar result, assignment default, or computed key captures reactive data in mutable storage. Follow subsequent copies and invoked readers, while respecting later overwrites and explicit snapshots.
