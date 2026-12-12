---
'@fictjs/compiler': patch
---

Keep later local writes intact when only part of a descriptor batch is overwritten. Preserve a live sibling reached through a closure, getter or method and report FICT-R006 when replay would also restore an observed, overwritten value.
