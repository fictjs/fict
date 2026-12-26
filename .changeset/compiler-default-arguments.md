---
'@fictjs/compiler': patch
---

Account for omitted and explicitly undefined arguments when following local function effects. Parameter defaults now use the captured references and earlier arguments selected by that call.
