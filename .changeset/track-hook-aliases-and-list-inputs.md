---
'@fictjs/compiler': patch
---

Preserve reactive reads through hook and namespace aliases, synchronous array callbacks, and named resource inputs. Keyed component rows now receive their current props after replacement or reordering. Lists with a custom `map` retain their own implementation.

Keep default-export metadata consistent with the value a module exports. CommonJS output now preserves cyclic star exports, explicit `__esModule` exports, default declaration names and module-level `arguments` lookup. Server-rendered SVG titles and styles retain their text and child nodes through hydration.
