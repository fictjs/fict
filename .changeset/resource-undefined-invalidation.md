---
'fict': patch
---

Limit `resource.invalidate(undefined)` to the explicit `undefined` key, just like prefetch and mutation key overrides. Call `resource.invalidate()` with no arguments to clear every key.
