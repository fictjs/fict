---
'@fictjs/compiler': patch
---

Keep references captured before a local object or array is replaced. Passing the replacement to a helper no longer exposes the old receiver unless the replacement still shares its contents.
