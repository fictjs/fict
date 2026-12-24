---
'@fictjs/compiler': patch
---

Preserve state setters in callbacks stored in a derived container. An event handler added with `actions.push({ run: () => count++ })` now updates subscribers when invoked.
