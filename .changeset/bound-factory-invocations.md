---
'@fictjs/compiler': patch
---

Keep the original receiver, bound arguments and defaults when calling a function returned by a local factory. Forward late arguments to the captured receiver without re-evaluating the factory.
