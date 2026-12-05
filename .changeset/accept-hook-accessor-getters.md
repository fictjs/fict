---
'@fictjs/compiler': patch
---

Accept inline synchronous getters such as `useDouble(() => count)` passed to a same-module hook under strict guarantees, when the hook only calls the getter from a function or object getter it returns or from a top-level `$memo`/`$effect` callback. Storing the getter, calling it during setup or from external callbacks, async getters and imported hooks still report `FICT-R005`, and `$memo`/`$effect` callbacks that call such a getter no longer report `FICT-M001`/`FICT-E001`.
