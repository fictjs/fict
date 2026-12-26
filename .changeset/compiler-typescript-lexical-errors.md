---
'@fictjs/compiler': patch
---

Report invalid identifier escapes, string escapes and numeric separators as source errors when TypeScript lookahead would otherwise drop the diagnostic. Scanning, analysis and compilation now agree on these inputs.
