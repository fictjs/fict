---
'@fictjs/compiler': patch
'@fictjs/vite-plugin': patch
---

Record exported functions and hook-returned functions that synchronously read reactive state as `reader` entries in module metadata schema 3 (`exportsV3`), and fail closed with `FICT-R006` when an importing component or hook stores their call result in setup for a reactive consumer instead of reading them inside JSX, `$memo`, `$effect`, or `untrack`.
