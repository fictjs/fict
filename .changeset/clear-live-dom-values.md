---
'@fictjs/runtime': patch
---

Clear missing form values on reused elements and during hydration so empty fields never submit the text “undefined” or select a matching option by mistake.
