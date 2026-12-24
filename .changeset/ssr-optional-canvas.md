---
'@fictjs/ssr': patch
---

Expose `canvas` as an optional peer so `createSSRDocument()` can use an application's installed drawing library under strict Yarn Plug'n'Play. SSR still works without `canvas`.
