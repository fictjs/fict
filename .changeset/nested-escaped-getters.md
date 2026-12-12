---
'@fictjs/compiler': patch
---

Retain nested getter reads in destructuring assignments when the source may have escaped and its data slots cannot be proven stable.
