---
'@fictjs/runtime': patch
'fict': patch
---

Notify store readers when a setter redefines its own property before throwing. Preserve the exception and avoid invoking the getter during assignment.
