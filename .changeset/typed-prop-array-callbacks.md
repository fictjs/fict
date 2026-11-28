---
'@fictjs/compiler': patch
'@fictjs/vite-plugin': patch
---

Recognize standard array callback ownership on typed props, destructured parameters, and local type aliases. The Vite integration resolves imported generic prop and resource result types with the consumer's installed TypeScript project.

Recheck type-only receiver declarations during Vite development and watch builds.
