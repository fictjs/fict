---
'@fictjs/vite-plugin': patch
---

Accept a JSDoc `@param` type as the declared type of a JavaScript parameter when proving array receivers, so `/** @param {{ items: string[] }} props */ function List({ items }) { return items.map(...) }` in a `.js` or `.jsx` module loaded by the TypeScript project (`allowJs`) can read other props inside the callback without `FICT-R002` or `FICT-R005`. Untyped parameters, `any` and JSDoc tags in TypeScript modules are still not trusted.
