---
'@fictjs/compiler': patch
---

Evaluate while and for loop entry from actual component factory inputs. Preserve for initializers but ignore body and update operations when the condition is already false.
