---
'@fictjs/compiler': patch
---

Track explicit component factory returns at their execution point. Skip later writes, keep the selected value local to the call and run active finally blocks in order.
