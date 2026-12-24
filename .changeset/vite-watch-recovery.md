---
'@fictjs/vite-plugin': patch
---

Recover dependency transforms after a failed `vite build --watch` with Rolldown 1.0–1.2. The plugin retries its own stale preloads through the bundler so preceding transforms still run.
