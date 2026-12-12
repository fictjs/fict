---
'@fictjs/compiler': patch
---

Share definite overwrites between plain property snapshot diagnostics and setup scheduling. Deleted or replaced values no longer reappear on later renders. Preserve diagnostics when a prior descriptor could prevent a reflective write.
