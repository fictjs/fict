---
'@fictjs/runtime': patch
---

Let template-only client bundles omit the general VNode prop descriptor and key handling. Components still share their setup, hydration and cleanup paths.
