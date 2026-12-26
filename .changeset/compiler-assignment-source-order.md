---
'@fictjs/compiler': patch
---

Read a cursor's previous value before replacing it in assignments like `cursor = cursor.child`. Assigning a variable to itself also preserves its existing references.
