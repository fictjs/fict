---
'@fictjs/runtime': patch
'@fictjs/ssr': patch
---

Render keyed HTML void elements without inserting hydration markers inside them. Server-rendered lists can now contain uncontrolled inputs.

The SSR package bundles its void-element check to support the full declared runtime peer range.
