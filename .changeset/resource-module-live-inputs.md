---
'@fictjs/compiler': patch
'fict': patch
---

Keep resource reads synchronized with inline and named data arguments, including resource handles imported through module re-exports. Explicit reactive getters and ordinary function-valued arguments keep their original calling conventions.

Capture ordinary variables and getters once, including fields mixed with live props in the same request. Refresh uses the captured values.
