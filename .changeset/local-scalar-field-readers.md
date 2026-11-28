---
'@fictjs/compiler': patch
---

Recognize synchronous local field readers that consume a record property and return a scalar. Retaining the record or invoking an opaque callback remains an ownership boundary.
