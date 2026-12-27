---
'@fictjs/runtime': patch
---

Add an internal binding for scalar JSX children. A fresh text node keeps its marker and owner without loading keyed reconciliation or move handling. Hydration still claims the server range.
