---
'@fictjs/compiler': patch
---

Preserve empty module specifiers for the module loader when compiling valid ECMAScript imports. Bundler metadata can resolve the empty string to a virtual module.
