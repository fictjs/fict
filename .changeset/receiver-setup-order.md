---
'@fictjs/compiler': patch
---

Keep local calls in setup order when a later write can change the selected method or trigger a receiver setter. Stable receivers and unrelated data properties still support live updates.
