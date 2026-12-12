---
'@fictjs/compiler': patch
---

Track reads and reject memo side effects through intact Reflect.apply calls. Resolve the actual receiver, bound arguments, conditional arity, default values and local aliases without invoking skipped defaults.
