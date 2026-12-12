---
'@fictjs/compiler': patch
---

Reject reflective operations inside memos when key conversion, property descriptors, receivers or prototype changes can run hidden user code. Retain proven local scalar writes.
