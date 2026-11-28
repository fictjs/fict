---
'@fictjs/compiler': patch
---

Compile components whose statement-level `if` or `switch` runs before a reactive early return. The early return keeps its reactive branch binding, and the earlier statement keeps the setup or `FICT-R006` fallback behavior it has without that return.
