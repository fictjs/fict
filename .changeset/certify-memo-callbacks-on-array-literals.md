---
'@fictjs/compiler': patch
---

Stop reporting FICT-M003 for `$memo` callbacks that call `filter`, `map`, `find` and similar methods on an array literal. The callback itself is still checked for side effects.
