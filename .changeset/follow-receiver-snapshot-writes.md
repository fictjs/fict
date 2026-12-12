---
'@fictjs/compiler': patch
---

Track stale values assigned through this by synchronous local methods and setters, including replacement methods, descriptor setters, aliases and explicit receivers. Exclude unselected inputs and unreachable assignments.
