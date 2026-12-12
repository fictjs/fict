---
'@fictjs/compiler': patch
---

Resolve direct synchronous call results using their actual arguments and receiver. Give each fresh allocation its own member identity while preserving aliases of returned inputs and immutable captures.
