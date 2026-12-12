---
'@fictjs/compiler': patch
---

Keep later overwrites and intentional snapshots intact when a simple method or setter forwards a primitive to another local property. Check the active receiver, descriptor changes and method replacements, and retain effectful arguments and observable calls.
