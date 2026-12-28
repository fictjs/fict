---
'@fictjs/vite-plugin': patch
---

Keep unused runtime helpers out of Vite production builds. Select the existing fallback for helpers missing from a verified older ESM build. External and unverified runtimes retain the optional imports.
