---
'@fictjs/compiler': patch
---

Skip resource key and getter diagnostics in branches that cannot execute, including short-circuited expressions. Requests behind conditions that may change still receive the usual checks.
