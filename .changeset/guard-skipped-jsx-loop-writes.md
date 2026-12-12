---
'@fictjs/compiler': patch
---

Do not unconditionally apply component writes after a conditional break or continue. Keep guaranteed writes outside the iteration.
