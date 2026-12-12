---
'@fictjs/compiler': patch
---

Report FICT-R006 when a plain local property or array index stores a reactive value later consumed by JSX, a memo, an effect or a return. Preserve explicit snapshots, unrelated fields and event-only reads.
