---
'@fictjs/compiler': patch
---

Preserve the identity of objects read from shallow copies when the copy or one of its fields is later replaced. Callbacks saved through those objects still receive escape checks.
