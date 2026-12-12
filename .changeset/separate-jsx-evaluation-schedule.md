---
'@fictjs/compiler': patch
---

Separate JSX component evaluation order from per-call value tracking so that each call can select its own path without walking the original syntax again.
