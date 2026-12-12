---
'@fictjs/runtime': patch
---

Keep internal store readers subscribed after a getter throws so replacing the property can recover without a manual read.
