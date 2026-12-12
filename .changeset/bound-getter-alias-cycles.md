---
'@fictjs/compiler': patch
---

Terminate static alias analysis for self-referential and mutually recursive getters. Distinguish a repeated resolution from a shorter remaining member path so valid chained reads still propagate their effects.
