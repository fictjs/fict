---
'@fictjs/compiler': patch
---

Recognize pure callbacks selected from single-use local objects, including spread and rest copies. Check the receiver of bind without running the callback or losing checks on subsequent invocations.
