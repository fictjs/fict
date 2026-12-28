---
'@fictjs/compiler': patch
---

Recognize local components that return another unkeyed component on the way to an HTML template. Shared, mutable or ambiguous calls keep the general renderer, as do runtimes without the new helper.
