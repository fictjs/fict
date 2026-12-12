---
'@fictjs/compiler': patch
---

Record direct getter reads for their effects without projecting the same nested return path at every declaration. Preserve result analysis at value consumers and avoid the redundant invocation snapshots on long getter chains.
