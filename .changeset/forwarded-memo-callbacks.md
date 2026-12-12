---
'@fictjs/compiler': patch
---

Check callbacks forwarded through local parameters, aliases and nested closures when a memo invokes them. Callbacks that are merely stored or returned remain lazy.
