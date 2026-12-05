---
'@fictjs/compiler': patch
---

Passing `$state` to an unshadowed primitive coercion (`String`, `Number`, `Boolean`, `parseInt`, `parseFloat`, `isNaN`, `isFinite`), a `Math` function or a `console` output method no longer reports `FICT-S002`. These calls read the value without keeping it, so `String(count)` and `$effect(() => console.log(count))` compile under `strictGuarantee`. Local, imported or aliased callees still report it.
