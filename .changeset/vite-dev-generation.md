---
'@fictjs/vite-plugin': patch
---

Invalidate each Vite environment once per file change, including when resumability is disabled. An SSR notification for the same edit now leaves new client preloads intact.
