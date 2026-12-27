---
'@fictjs/vite-plugin': patch
---

Fix intermittent missing local module metadata errors when Vite transforms multiple importers of a shared dependency concurrently, including SSR builds with eager `import.meta.glob` imports.
