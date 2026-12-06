---
'@fictjs/compiler': patch
---

Stop reporting `FICT-H` for computed keys on an object or array literal that a `$memo` or `$effect` callback, an event handler or another nested function creates and never rebinds. Counting into `const acc = {}` with `acc[word] = (acc[word] ?? 0) + 1` in a `for` loop no longer fails a strict build. Computed keys on state, on aliases of state, on values read out of such a container, on rebound `let` bindings and on containers declared directly in a component or hook body are still reported.
