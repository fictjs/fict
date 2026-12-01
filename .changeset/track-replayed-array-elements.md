---
'@fictjs/compiler': patch
---

Reject conditional branches that repeatedly mutate setup objects through fresh array elements, local method references, or synchronous apply calls.
