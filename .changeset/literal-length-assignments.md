---
'@fictjs/compiler': patch
---

Truncate stale array entries on length writes and keep newly created holes distinct from live callbacks, including in isolated reader arrays.
