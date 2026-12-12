---
'@fictjs/runtime': patch
---

Cancel a pending ref when the previous ref unmounts its owner. Release callback and object refs exactly once when attaching them triggers unmount.
