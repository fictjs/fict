---
'@fictjs/compiler': patch
---

Prevent isolated array mutations from replaying on each state update and changing the length or order. Preserve user-defined methods and externally observed effects.
