---
'@fictjs/runtime': patch
---

Rebuild server content that does not fit its JSX. A page showed `[object Object]`, lost or repeated content, or stopped with an error when the browser had moved nodes while parsing the server's HTML: `<table><Row /></table>` gets a `<tbody>`, and `<p><List /></p>` ends before the list. HTML without comments, for example from a proxy that minifies it, had the same effect. Some of these cases were not reported either.

Such an element is now rendered anew, and `onHydrationIssue` reports it. With `strictHydration: true`, hydration throws.
