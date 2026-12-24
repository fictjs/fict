---
'fict': patch
---

Release unowned resource values and keys in `cache.mode: 'none'`, including when an updater or reset getter throws. Optimistic writes still update active readers.
