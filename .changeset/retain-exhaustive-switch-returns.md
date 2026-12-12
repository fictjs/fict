---
'@fictjs/compiler': patch
---

Keep diagnostics for a JSX factory that always returns a class from an exhaustive switch even when the discriminant is unknown. Allow mixed alternatives or a break to reach the later return.
