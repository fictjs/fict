---
'@fictjs/compiler': patch
---

Check callback escapes through linked objects without enumerating every path around a cycle. Traversing a cursor and writing to a node no longer exhausts the storage analysis budget for ordinary property aliases.
