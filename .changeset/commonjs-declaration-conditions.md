---
'fict': patch
'@fictjs/runtime': patch
'@fictjs/router': patch
'@fictjs/ssr': patch
'@fictjs/eslint-plugin': patch
---

Select CommonJS declarations for `require` and ESM declarations for `import` across all typed entry points, including the automatic JSX runtimes. This fixes TypeScript errors in CommonJS projects using Node16 or Node18 module resolution.
