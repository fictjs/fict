---
'@fictjs/compiler': patch
---

Recognize a resource getter when setup marks the function with `reactive(get)` and passes a const alias to `read`. The same side effect checks now apply to the original function and its aliases.
