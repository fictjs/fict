---
'@fictjs/compiler': patch
---

Account for definite overwrites when a later destructuring pattern reads a local property or array. Keep reads that happen before the overwrite subject to FICT-R006.
