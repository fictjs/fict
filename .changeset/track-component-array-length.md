---
'@fictjs/compiler': patch
---

Track sparse writes, deletion and truncation of local arrays used to select JSX components. Preserve holes when an array is extended and isolate uncalled writes.
