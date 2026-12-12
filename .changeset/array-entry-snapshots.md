---
'@fictjs/compiler': patch
---

Use the reaching array element at each read when diagnosing setup snapshots. Follow indexed writes, insertions, fills, removals and position changes without flagging unrelated slots or removed values.
