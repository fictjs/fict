---
'@fictjs/compiler': patch
---

Inspect occupied indices on closed sparse arrays when resolving JSON.stringify hooks and replacers. Preserve indexed getters and toJSON calls, and report an analysis limit if a full projection of a large open array is necessary.
