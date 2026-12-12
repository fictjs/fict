---
'@fictjs/compiler': patch
---

Propagate reachable closure origins before tracing overlapping getter paths. Avoid enumerating exponentially many empty chains while preserving possible captures on live paths.
