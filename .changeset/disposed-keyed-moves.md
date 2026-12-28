---
'@fictjs/runtime': patch
---

Stop reordering a keyed list when a DOM callback disposes it during a move, including focused inputs and rows with multiple nodes. A failed move in a live list still triggers rollback.
