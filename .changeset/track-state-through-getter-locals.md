---
'@fictjs/compiler': patch
---

Detect nested writes to shallow state returned through destructured locals and intermediate getter results. Preserve writes to fresh containers, including objects created by rest destructuring.
