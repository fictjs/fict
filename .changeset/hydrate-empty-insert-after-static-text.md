---
'@fictjs/runtime': patch
---

Hydrating an empty insert that follows static text, such as `<p>Hello {name}</p>` with a nullish, boolean or empty `name`, no longer reports an extra server-rendered node or throws under `strictHydration`.
