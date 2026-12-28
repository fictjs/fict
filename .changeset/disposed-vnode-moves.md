---
'@fictjs/runtime': patch
---

Finish removing obsolete VNode ranges if a cleanup or DOM callback disposes the owner during an update. Preserve siblings that a callback moved to another parent and skip pending mounts.
