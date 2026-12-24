---
'@fictjs/compiler': patch
---

Track the key and preserve ordinary fields when calling a local resource through a stable method alias, a destructured `read`, or `users.read?.(key)`. Strict builds also detect writes that would run again. Methods that may have been replaced outside the module keep their original arguments.
