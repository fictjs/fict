---
'@fictjs/runtime': patch
'fict': patch
---

Refresh store consumers when freezing or locking a property changes a proxied object or bound method back to its original value. Preserve method identity while the property is only sealed.
