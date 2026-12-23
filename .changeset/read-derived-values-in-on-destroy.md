---
'@fictjs/runtime': patch
---

Let `onDestroy` read a prop or a derived value that nothing read before. `function Row({ id }) { onDestroy(() => release(id)); … }` threw "Cannot read a memo disposed before its first successful evaluation" when the component unmounted.
