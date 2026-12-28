---
'@fictjs/runtime': patch
---

Load async dependency tracking and suspension cleanup only from the features that use them. Synchronous memo bundles can omit both paths. A first untracked read still forwards rejections to its active error scope.
