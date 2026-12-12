---
'@fictjs/runtime': patch
'fict': patch
---

Refresh store readers when a getter is replaced or deleted, even if its replacement matches the first result and the getter has since changed through another dependency.
