---
'@fictjs/compiler': patch
---

Keep `alias.page` live in a resource request when `const alias = state` refers to a hook parameter and another field uses `untrack(() => state.page)`. Only the untracked field keeps its initial value.
