---
'@fictjs/runtime': patch
---

Recover a missing template marker for scalar JSX text. Keep the new marker and the text under the same owner and roll back both when setup fails.
