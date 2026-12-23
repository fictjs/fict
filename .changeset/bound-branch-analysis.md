---
'@fictjs/compiler': patch
---

Compile time no longer doubles with every `if`, `switch`, loop and `try` statement at the top level of a component or hook. A component with 20 of them failed with `FICT-PASS-BUDGET` before.
