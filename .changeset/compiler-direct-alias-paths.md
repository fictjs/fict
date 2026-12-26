---
'@fictjs/compiler': patch
---

Reduce allocation when resolving long sequences of local copies. Keep the original lookup order when aliases loop back to an earlier value or pass through a property.
