---
'@fictjs/compiler': patch
---

Preserve the HIR dependency of read-only state used in an assignment default without reporting a stale snapshot. Continue to diagnose defaults that can observe changing state.
