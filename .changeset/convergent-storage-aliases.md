---
'@fictjs/compiler': patch
---

Avoid exhausting the storage budget on convergent property aliases. Preserve distinct traversal histories, wildcard semantics, and the existing guard against growing projections.
