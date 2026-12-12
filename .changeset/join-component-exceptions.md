---
'@fictjs/compiler': patch
---

When multiple control paths throw to the same local handler, select JSX tags using their combined values and exclude unreachable normal completion.
