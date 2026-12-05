---
'@fictjs/compiler': patch
---

Point `FICT-R005` help to `resource` from `fict/plus` when the callback that captures reactive state is async or a `then`, `catch` or `finally` continuation, such as `onMount(async () => { rows = await load() })`. Listener and timer callbacks keep the cleanup guidance.
