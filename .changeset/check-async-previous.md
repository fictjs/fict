---
'@fictjs/runtime': patch
'fict': patch
---

Require the results of `$async` and `createAsyncMemo` to be valid inputs to the next run. TypeScript now rejects a producer that expects a string in `context.previous` but returns a number.
