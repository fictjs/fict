---
'@fictjs/vite-plugin': patch
---

Use the smaller template entry for direct imports of verified HTML components in client application builds. Check the loaded code and runtime again on cache hits. Opaque, rewritten, cyclic and external components keep the general renderer.
