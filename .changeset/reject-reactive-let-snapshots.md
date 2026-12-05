---
'@fictjs/compiler': patch
---

Report `FICT-R006` when a reassigned `let` or `var` stores a reactive read (an assignment, loop accumulation or a synchronous callback such as `forEach`) and JSX, a `$memo`/`$effect` callback or a returned value reads it. These consumers kept a one-time setup snapshot and never updated, and a hook that returned such a local made the component crash with `is not a function`. Under the default `strictGuarantee` the build now fails closed. Setup-only reads, event handlers, `untrack` snapshots and reassigned hook or factory results are unchanged.
