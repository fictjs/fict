---
'@fictjs/runtime': patch
---

Prevent a queued list start from recreating rows after the initial flush throws. Disposing a failed render now releases its list inputs and markers even when setup never reached the normal cleanup registration. Explicit retries stay available while the owner lives.
