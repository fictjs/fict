---
'@fictjs/compiler': patch
---

Keep nested method reads reactive when a method is updated through an alias or shallow copy. Match writes to the object actually reached, sharing a lazy index per compilation.
