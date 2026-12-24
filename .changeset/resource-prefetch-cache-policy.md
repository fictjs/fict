---
'fict': patch
---

Apply the same cache policy to resource prefetches and reads. Prefetch now refreshes settled entries after arguments or reset tokens change, respects cached failures, and keeps stale data visible during background revalidation.
