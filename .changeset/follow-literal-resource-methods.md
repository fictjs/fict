---
'@fictjs/compiler': patch
---

Treat `users['read'](key)` like `users.read(key)` for a known resource. An ordinary field alongside a reactive key is evaluated once, and strict mode checks the key for repeated writes.
