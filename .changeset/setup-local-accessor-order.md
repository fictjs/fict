---
'@fictjs/compiler': patch
---

Avoid FICT-R005 for local accessors used synchronously during setup. Preserve ordered reads and writes, and keep checking exposed accessors, deferred state writes, and returned closures.
