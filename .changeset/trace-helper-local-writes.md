---
'@fictjs/compiler': patch
---

Diagnose reactive values stored by setup helpers at the actual invocation, including defaults, nested calls, and iteration counts. Ignore unreachable calls, unused arguments and parameters overwritten before use.
