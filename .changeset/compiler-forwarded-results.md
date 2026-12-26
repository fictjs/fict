---
'@fictjs/compiler': patch
---

Track references returned by local functions when passed directly to another call. Writes and escapes through the selected fields now invalidate unsafe reactive callbacks just as they do when the result is assigned to a variable first.
