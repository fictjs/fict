---
'@fictjs/runtime': patch
---

Retry a memo after its inputs change when a reactive consumer caught an error on the first read. Unobserved callers can still retry directly.
