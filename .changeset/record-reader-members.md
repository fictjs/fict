---
'@fictjs/compiler': patch
---

Track synchronous readers exposed through static properties of exported object literals. Consumers now diagnose stale setup snapshots with `FICT-R006` and recognize these reads inside `$memo` and `$effect`. Rebuild libraries to publish the new facts in their existing schema 3 metadata.
