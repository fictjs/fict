---
'@fictjs/compiler': patch
---

Report stale local property reads performed through getters and invoked receiver methods. Follow receiver aliases and direct helper calls, while preserving untracked reads and inactive method values.
