---
'@fictjs/compiler': patch
---

Check plain-property transfers between bindings, aliases and data slots in evaluation order. Reuse a lazy index for reads and overwrites and preserve unrelated fields, event-only uses and explicit snapshots.
