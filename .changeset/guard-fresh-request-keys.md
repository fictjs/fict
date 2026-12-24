---
'@fictjs/compiler': patch
---

Report `FICT-R006` when a reactive projection such as `users.read(() => 42).data` can start another request on every update. Store the function or the view in a setup constant to keep the key stable.
