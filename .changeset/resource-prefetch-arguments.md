---
'fict': patch
---

Keep the original request arguments when another prefetch joins the same pending cache key. A later read now reuses the matching request or fetches the correct data for different inputs.
