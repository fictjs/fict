---
'@fictjs/runtime': patch
---

Run `onMount` callbacks inside `createAsyncEffect` after a successful commit mounts. Preserve the current work while data is pending and cancel unmounted callbacks on disposal.
