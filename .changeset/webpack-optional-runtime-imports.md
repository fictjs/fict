---
'@fictjs/webpack-plugin': patch
---

Preserve optional access to imported runtime state in Webpack 5.61–5.70. This prevents client startup and hydration from throwing when the optional SSR host is absent.
