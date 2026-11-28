---
'fict': patch
---

Evaluate a resource argument accessor once per tracked update. The cache key and fetcher now receive the same object, including when an accessor creates a fresh object.
