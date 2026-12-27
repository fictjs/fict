---
'@fictjs/runtime': patch
---

Reduce the work required to locate bindings in client-rendered templates. Ordinary row elements skip redundant DOM property reads and client-only applications skip hydration probes.
