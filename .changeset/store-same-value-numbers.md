---
'@fictjs/runtime': patch
'fict': patch
---

Use Object.is for store property values and descriptors. Readers now observe transitions between positive and negative zero and skip repeated NaN writes, including row updates and reconciled stores.
