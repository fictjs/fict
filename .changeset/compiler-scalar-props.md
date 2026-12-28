---
'@fictjs/compiler': patch
---

Use text insertion for proven scalar values passed to a single local component through a destructured prop. Keep reactive prop accessors, delegated event reads and normal insertion for uncertain values.
