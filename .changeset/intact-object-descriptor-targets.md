---
'@fictjs/compiler': patch
---

Avoid spurious FICT-R002 diagnostics for the target of intact Object.defineProperty and Object.defineProperties calls, including immutable aliases and returned targets. Continue to validate captured callbacks and shadowed methods.
