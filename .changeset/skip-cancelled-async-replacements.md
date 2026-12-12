---
'@fictjs/runtime': patch
---

Avoid invoking an async producer after abort listeners, iterator teardown or cleanup synchronously dispose it during a refresh.
