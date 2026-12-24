---
'@fictjs/compiler': patch
---

Keep resource views live when a component reads a marked getter through a prop, context, object, class, or function. Both `const data = users.read(reactive(() => id)).data` and early returns on the view's loading state now follow the input. The getter does not subscribe a surrounding effect to the resource's dependencies.
