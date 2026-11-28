---
'@fictjs/compiler': patch
---

Specialize keyed JSX rows from local array signals and stores when their array writes, method and uses are known. This retains the existing row bindings when a record changes or moves.

Keep native method dispatch when an assignment exposes the replacement array.
