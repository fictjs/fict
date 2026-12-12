---
'@fictjs/compiler': patch
---

Do not report memo writes or mutable snapshot reads from callbacks that a known local array cannot invoke. Distinguish holes, undefined sort inputs and implicit reduction seeds, and keep checking the receiver and argument expressions.
