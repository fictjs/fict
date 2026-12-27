---
'@fictjs/compiler': patch
---

Preserve reader diagnostics through immutable copies, default member exports and synchronous wrappers in forwarding modules. A copied function keeps its reader contract while the result of calling it remains an ordinary value.
