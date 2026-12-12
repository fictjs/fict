---
'@fictjs/compiler': patch
---

Capture thrown component values before intervening finalizers can change the original binding. Respect an overriding throw or return inside the finalizer.
