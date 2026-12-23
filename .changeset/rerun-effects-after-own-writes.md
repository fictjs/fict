---
'@fictjs/runtime': minor
---

Always run an effect again after it writes state that it has read. Before, the second run was lost when anything read the new value before the first run ended, so a `console.log(status)` after `status = 'ready'` changed what the effect did. Signal reads after a write that a nested effect depends on are tracked now, too.

An effect that writes a value and then uses it does its work twice now. Return after the write to leave the work to the second run. An effect that changes the state in every run, like `count = count + 1; log(count)`, is now stopped by cycle protection.
