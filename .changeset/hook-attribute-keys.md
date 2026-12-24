---
'@fictjs/compiler': patch
---

Read hook accessors through constant string and number keys while preserving event handlers. Strict builds report `FICT-H002` for unresolved keys in JSX attributes and component children where the receiver could get an accessor in place of its value.
