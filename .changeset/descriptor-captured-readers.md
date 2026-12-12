---
'@fictjs/compiler': patch
---

Diagnose reactive callbacks retained by Object.create and descriptor definitions. Resolve nested aliases at the call site so later writes cannot attach callbacks retroactively.
