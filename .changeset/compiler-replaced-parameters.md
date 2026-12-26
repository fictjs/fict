---
'@fictjs/compiler': patch
---

Avoid reporting an escaping callback when a parameter has been replaced with a fresh local container. A reference saved before the replacement still points to the original object.
