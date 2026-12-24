---
'@fictjs/compiler': patch
---

Allow `view.refresh()` on an intact resource view created with a reactive key. Refreshing the view does not mutate the state used as its input. Writes through the view's data still undergo mutation checks.
