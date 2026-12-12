---
'@fictjs/runtime': patch
---

Release pending portal content when rendering, clearing previous content or inserting a custom element synchronously stops the portal or its owner. Abandoned content no longer runs refs or mount callbacks.
