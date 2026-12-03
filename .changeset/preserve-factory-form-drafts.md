---
'@fictjs/compiler': patch
'@fictjs/runtime': patch
---

Preserve server DOM and pre-hydration form input when JSX is queued in local arrays or prepared by a render helper from another module. Keep factory evaluation synchronous and preserve imperative DOM reads.
