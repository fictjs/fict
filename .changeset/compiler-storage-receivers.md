---
'@fictjs/compiler': patch
---

Check the object receiving an assignment or `Reflect.set` when diagnosing escaping callbacks. Replacing a local field that held an external reference now stays local. Writes into shared objects reached through shallow copies still receive escape checks.
