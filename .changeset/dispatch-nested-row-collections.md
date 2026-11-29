---
'@fictjs/compiler': patch
'@fictjs/runtime': patch
---

Keep keyed rows for nested lists whose row values are plain arrays, so immutable outer row updates preserve the inner DOM and its input state. A row value with its own `map` still renders through that method.
