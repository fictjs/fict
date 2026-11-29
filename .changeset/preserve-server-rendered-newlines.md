---
'@fictjs/ssr': patch
---

Preserve carriage returns in server-rendered HTML text and the initial newline in `pre`, `listing` and `textarea` elements, so the browser sees the same text before and after hydration.
