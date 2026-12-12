---
'@fictjs/compiler': patch
---

Reject `fill`, `copyWithin` and reflective object writes to external values in a memo. Keep writes to fresh local data containers available.
