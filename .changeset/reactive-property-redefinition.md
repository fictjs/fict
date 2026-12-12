---
'@fictjs/compiler': patch
---

Report unsafe repeated Object.defineProperty and Object.defineProperties setup effects even when the target is never read again. Respect existing data-property flags, explicit snapshots, and writable or configurable properties.
