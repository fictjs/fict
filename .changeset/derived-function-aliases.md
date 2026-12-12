---
'@fictjs/compiler': patch
---

Keep derived values reactive when a synchronous reader is called through an immutable function alias, a bound function, `call` or `apply`.
