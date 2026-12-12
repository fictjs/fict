---
'@fictjs/compiler': patch
---

Track reactive reads and external writes when a function returned by a getter is invoked directly, through an alias or as a callback. Selecting or binding the function alone does not run its body.
