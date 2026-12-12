---
'@fictjs/runtime': patch
'fict': patch
---

Give records inheriting from a store their own reactive identity. Keep shadowed keys independent and resume tracking inherited values and presence when an override is removed.
