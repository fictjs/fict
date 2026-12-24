---
'@fictjs/compiler': patch
---

Report `FICT-R006` when setup keeps a result from a helper that forwards a closure over changing state to a resource. Pass a value to the helper or use `reactive(() => id)` directly at the resource's `read` call.
