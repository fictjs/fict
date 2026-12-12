---
'@fictjs/compiler': patch
---

Preserve source order for copies of literal state accessed exclusively through zero-argument reads. Mutable signals and function-valued state still require live reads or an explicit untracked snapshot.
