---
'@fictjs/compiler': patch
---

Check eager iterator callbacks for side effects even when the array is read through a local alias, a state binding or an outer variable.
