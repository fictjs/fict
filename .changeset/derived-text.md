---
'@fictjs/compiler': patch
---

Reuse the existing scalar proof for JSX text expressions such as `{count * 2}` and their single-use local derivations. Expressions that can invoke user code or change the kind of child still use general insertion.
