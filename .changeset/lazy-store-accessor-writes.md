---
'fict': patch
---

Keep `$store` getters lazy when assigning to a previously observed setter. A transformed value or a getter error is now observed on the next reactive read.
