---
'@fictjs/runtime': patch
---

Keep a request that JSX reads directly until its expression has the next value. `<h1>{users.read(id).data?.name}</h1>` showed the first user for good. With `cache: { mode: 'none' }`, such a text or list never showed its data, and inside `Suspense` it sent the request without end. What the expression had created, here the view of the request, ended as soon as it returned a text or a list.

This covers everything that an expression creates while it computes its value, such as `createMemo`, `createEffect` and `onCleanup`. The next evaluation starts before the last one ends, so a request that both of them read is not repeated.
