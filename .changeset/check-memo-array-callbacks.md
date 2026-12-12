---
'@fictjs/compiler': patch
---

Report `FICT-M003` for side effects in sorting and iteration callbacks on memo-local arrays. Keep pure local accumulators and comparators supported while checking custom methods and setters on local objects.
