---
'@fictjs/compiler': patch
---

Reuse one runtime binding index when resolving imported members, hooks and state declarations. Modules with many calls avoid repeated scans of the symbol table, including when TypeScript declarations are erased.
