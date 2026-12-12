---
'@fictjs/runtime': patch
---

Read a returned thenable’s `then` method once in `useTransition` so a one-shot getter cannot cause pending state to clear before the asynchronous work finishes.
