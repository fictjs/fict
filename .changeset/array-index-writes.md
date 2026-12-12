---
'@fictjs/compiler': patch
---

Track assignments to array slots that reach a call, an iterator, a destructuring pattern or an expanded argument list. Preserve earlier reads and discard definitively overwritten functions.
