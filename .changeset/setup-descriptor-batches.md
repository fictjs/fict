---
'@fictjs/compiler': patch
---

Process local Object.defineProperties writes in source order with the same builtin and property lookup as snapshot diagnostics. Keep the whole operation live when another dynamic property still needs updates.
