---
'@fictjs/compiler': patch
---

Use actual argument positions for local setup writes through call, apply, Reflect.apply and bound helpers. Preserve missing arguments and avoid re-reporting a stored element at its later use.
