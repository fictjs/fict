---
'@fictjs/compiler': patch
---

Keep keyed rows for `createSignal` lists in DOM template output when the signal is also read, exported or written with a computed value, such as `rows([...rows(), item])`. These lists previously rebuilt every row on each change without a diagnostic. The runtime keeps keyed rows while the getter returns a plain `Array` and otherwise calls the value's own `map`.
