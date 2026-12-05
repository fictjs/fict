---
'@fictjs/compiler': patch
---

`createPortal(() => <Content />, target)` accepts reactive content under `strictGuarantee`. The render callback runs in a render effect owned by the component that creates the portal, so it no longer reports `FICT-R002` or `FICT-R005`. Passing a reactive value as the portal target is still rejected.
