---
'@fictjs/runtime': patch
---

Keep duplicate key identities on their live rows. Reorders that encounter a duplicate look up previous occurrences in order, so lists no longer need to maintain a second index through failures and removals.
