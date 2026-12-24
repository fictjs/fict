---
'@fictjs/compiler': patch
---

Report `FICT-R005` when a view depends on changing state captured only by a plain request function. Use `users.read(id)` or `users.read(reactive(() => id))` to request each new ID. Plain functions still reach the fetcher unchanged.
