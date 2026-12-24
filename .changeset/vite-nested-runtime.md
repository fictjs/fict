---
'@fictjs/vite-plugin': patch
---

Fix Vite 7 development and production builds when pnpm installs `@fictjs/runtime` only as a dependency of `fict`. Projects that install the runtime directly still use the application copy.
