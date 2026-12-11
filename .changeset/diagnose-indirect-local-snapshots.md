---
'@fictjs/compiler': patch
---

Report `FICT-R006` when a reassigned destructured local or a local populated through a synchronous reader would leave JSX showing a stale value. Resolve Fict's `untrack` by its import binding when checking explicit snapshots.
