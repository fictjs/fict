---
'@fictjs/compiler': patch
---

Withhold `FICT-M001` and `FICT-E001` when the compiler cannot rule out a subscription through an opaque import, dynamic dispatch or a getter. This includes older schema 3 packages that omit the imported object's member metadata. Unknown calls alone do not cause a setup snapshot error. Pure local callbacks and known non-reader exports still receive dependency advice.
