---
'@fictjs/compiler': patch
---

Keep setup edits that write outside a derived container out of its memo. Strict builds report `FICT-R006` when a consumer would depend on replaying an unsafe edit, including a write inside a helper or a sort comparator.
