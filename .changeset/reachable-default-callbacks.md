---
'@fictjs/compiler': patch
---

Track reactive reads and memo writes when a helper invokes a default callback, including forwarded calls and returned closures. An explicit replacement callback keeps the unused default lazy.
