---
'@fictjs/runtime': patch
---

Notify subscribers when an async memo is disposed even if its cleanup throws. Keep the original cleanup error visible to the caller.
