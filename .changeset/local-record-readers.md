---
'@fictjs/compiler': patch
---

Keep same-module setup values live when a statically selected method or getter of a constant object is proven to read manual signals without side effects. This includes simple aliases, destructuring and pure wrappers. One-time work and explicit `untrack` calls retain their original evaluation behavior.
