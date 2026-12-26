---
'@fictjs/compiler': patch
---

Use the declared receiver and argument positions for local methods named `call`, `apply`, or `bind` when checking whether a mutation can invalidate a reactive callback.
