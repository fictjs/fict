---
'@fictjs/runtime': patch
'fict': patch
---

Keep the value an effect read when it writes to its own dependency and another reader commits the change. Cleanup sees a later value only if the effect tracked it again.
