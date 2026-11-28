---
'@fictjs/compiler': patch
---

Recognize a native event listener or timer paired with its cleanup in a synchronous effect or mount callback. A component can update its local state directly from the handler.
