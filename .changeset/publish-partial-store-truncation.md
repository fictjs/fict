---
'fict': patch
---

Keep $store array length, deleted indices, membership and key enumeration in sync when non-configurable entries prevent a full truncation. Handle sparse arrays without scanning every position.
