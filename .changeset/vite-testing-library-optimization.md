---
'@fictjs/vite-plugin': patch
---

Let Vite prebundle `@fictjs/testing-library` during development. This fixes missing named exports from CommonJS dependencies such as `aria-query` while keeping the runtime shared with the application.
