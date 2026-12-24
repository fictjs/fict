---
'@fictjs/runtime': patch
'fict': patch
---

Allow an effect cleanup to read a lazy memo for the first time during unmount, even when the memo was declared after the effect and no `onDestroy` callback was registered.
