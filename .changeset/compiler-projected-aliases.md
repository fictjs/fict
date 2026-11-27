---
'@fictjs/compiler': patch
---

Bound recursive property projections during callable and storage analysis. The compiler keeps explicit deep property reads and abandons incomplete execution proofs. Immutable histories that retain an earlier callback compile in both modes.
