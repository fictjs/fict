---
'@fictjs/vite-plugin': minor
---

Add experimental `statePreservingHmr: true` for compatible client TSX edits. Each mounted leaf keeps its local scalar state while handlers and effects are recreated. Unsupported changes reload the page. The default and production output stay unchanged.
