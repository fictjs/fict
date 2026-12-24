---
'@fictjs/runtime': patch
---

Move and remove the nodes that a list row has now. A row component whose root changes, for example with `if (user.loading) return <Spinner />`, a condition, a list or a context value, kept the nodes of its first render in the list. When the list then changed its order, the old nodes came back to the page and the current ones stayed at their old place.
