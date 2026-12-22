---
'@fictjs/compiler': patch
---

Call the accessor for every read of a derived value. An expression that read the same derived value twice, such as `size * size` or `Math.max(size, size)`, compiled the second read as the accessor function itself and rendered `NaN` or function source.
