---
'@fictjs/compiler': patch
---

Use the lightweight text binding for direct JSX reads of local state when every write produces a string, number or bigint. A dynamic value, a foreign namespace or a runtime without the optional helper keeps the general insertion path.
