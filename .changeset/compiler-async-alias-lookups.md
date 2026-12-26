---
'@fictjs/compiler': patch
---

Reuse async source checks when compiling long chains of local aliases. Accessor identities, property reads, and conditional branches retain their distinct behavior.
