---
'@fictjs/runtime': patch
---

Keep JSX that setup stores in a constant when the page shows it again. It disappeared, or stayed on the page, in these cases:

- Two branches share it. In `const header = <h1>Title</h1>; if (loading) return <main>{header}<Spinner /></main>; return <main>{header}<Page /></main>` the header was missing after the first switch.
- A fragment is next to a value that changes, as in `const title = <>Hello <b>you</b></>; return <Card>{title}{count}</Card>`.
- A condition hides a fragment that got new content after its insertion. The new nodes stayed on the page.

A stored value is still one piece of DOM: it is at the place that inserted it last, and its bindings keep updating it while no place shows it.
