---
'@fictjs/compiler': patch
---

Accept proven primitive state passed to any function, so an imported formatter such as `{fmt(count)}`, `fmt(count + 1)`, `save(count)` in an event handler or `encodeURIComponent(query)` no longer fails a strict build with `FICT-S002` or `FICT-R002`. The value is a copy the callee can neither retain nor mutate, and the call reruns when the state changes. `JSON.stringify` without a replacer function, `Object.keys`, `Object.getOwnPropertyNames` and `Array.isArray` also accept object state. Object state passed to an unknown function and stateful hook arguments are still reported, and the `FICT-S002` help now suggests passing primitive fields such as `String(user.name)`.
