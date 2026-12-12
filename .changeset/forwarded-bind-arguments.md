---
'@fictjs/compiler': patch
---

Keep the arguments of bound callbacks when they pass through local helpers, literal fields and array operations. Calls to different bindings of the same function now use their own argument lists.
