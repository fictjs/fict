---
'@fictjs/runtime': patch
'fict': patch
---

Update DOM bindings between client mount effects. If the first effect shows a conditional element, the next effect can use its ref immediately. Synchronous server HTML still reflects setup values.
