---
'@fictjs/compiler': patch
---

Use the same production HTML mount path for local `const` arrows and anonymous functions as for function declarations when every reference is a direct render root. Exported and shared components keep the namespace fallback.
