---
'@fictjs/vite-plugin': patch
---

Use the project's optional `@typescript/typescript6` language service when the main TypeScript package lacks the required API. This restores imported type information for diagnostics such as `FICT-R005` in TypeScript 7 projects with the compatibility package installed.
