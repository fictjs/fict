---
'@fictjs/compiler': patch
---

Report `FICT-R005` when an effect or memo first reads state through a helper in a deferred callback or after `await`. Synchronous reads through helpers, getters and array callbacks still count as tracked dependencies.
