---
'@fictjs/compiler': patch
---

Keep callbacks local when a variable that previously pointed to a property or parameter is reassigned. Writes through the previous reference still trigger escape checks.
