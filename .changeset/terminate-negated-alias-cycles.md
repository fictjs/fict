---
'@fictjs/compiler': patch
---

Stop following negations when the same expression is encountered again. Retain conservative snapshot checks for cyclic conditions and continue to skip writes guarded by a proven false value.
