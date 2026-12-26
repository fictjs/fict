---
'@fictjs/compiler': patch
---

Use the field values at each helper call to decide which destructuring defaults can run. Account for conditional deletion, inherited fields, and fields supplied by aliases or spreads.
