---
'@fictjs/compiler': patch
---

Resolve TypeScript assertions on the left of an assignment consistently for local variables, object fields, array elements and receiver writes. This keeps later overwrites effective and restores missing FICT-R006 diagnostics for live plain snapshots.
