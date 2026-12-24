---
'fict': patch
---

Allow an independent resource read to retry immediately after an uncached failure or a response with zero TTL. A reactive view updating in response to the result can still read it without starting another request.
