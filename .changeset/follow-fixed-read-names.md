---
'@fictjs/compiler': patch
---

Keep marked getters and computed keys live for a local resource accessed through an optional receiver, a constant `'read'` key or a template without substitutions. Preserve short-circuiting and evaluate the original method lookup.
