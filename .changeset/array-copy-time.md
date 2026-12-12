---
'@fictjs/compiler': patch
---

Copy edited slots at each array spread, including spreads in local push, unshift and splice calls. Preserve high sparse positions and distinguish self-copies from later writes.
