---
'@fictjs/compiler': patch
---

Avoid scope-escape errors for a synchronous local reader called with its own isolated receiver. Bound readers must stay within their owner, and retained or replaced functions keep their escape checks.
