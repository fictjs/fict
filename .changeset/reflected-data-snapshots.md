---
'@fictjs/compiler': patch
---

Follow reactive data stored in plain objects by Reflect.set, defineProperty and defineProperties. Resolve aliases, updated descriptors and explicit receivers before checking consumers.
