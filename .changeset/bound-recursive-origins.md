---
'@fictjs/compiler': patch
---

Bound the compiler's search for the origin of a value when recursive functions select properties of their own results. Compiling a traversal such as `return descend(node, depth - 1).child` now terminates regardless of branch order.
