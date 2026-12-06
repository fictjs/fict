---
'@fictjs/compiler': patch
---

Keep the string receiver proof of a `$state` updated by concatenation, so `text += '/'` or `text = text + suffix` no longer makes `text.trim()` or `text.padStart(4)` fail with `FICT-M`. Arithmetic updates such as `count *= 2` keep a number receiver; `count += value` keeps it only when `value` is known to be a number.
