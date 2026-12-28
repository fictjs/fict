---
'@fictjs/vite-plugin': patch
---

Keep unused runtime helpers out of Vite production builds when the bundled runtime provides the compiler's template helpers. Older, external and unverified runtimes retain the optional imports.
