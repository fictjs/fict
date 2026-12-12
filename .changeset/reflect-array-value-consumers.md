---
'@fictjs/compiler': patch
---

Follow the value that Reflect.set writes to an array through subsequent edits and consumers such as at, map and spread calls. A deleted or overwritten value no longer causes a stale snapshot warning.
