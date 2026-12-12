---
'@fictjs/compiler': patch
---

Keep earlier component factory exits separate from later writes and merge their results at the call boundary. Respect the scope of each finally block.
