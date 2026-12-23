---
'@fictjs/compiler': patch
---

Call a hook once when the expression around it is computed again. `const label = usePrefix() + props.name` and `<p>{usePrefix() + props.name}</p>` called the hook again after setup when the hook had state of its own. That stopped with "Invalid hook call" (`FICT:E_HOOK_OUTSIDE_RENDER`), and the page kept the old text. Setup now runs each of these calls once, in source order, and only the reads of the result are repeated.

JSX follows the accessors of such a result: `<p>{useCart().total}</p>` kept its first value before, and it is live now. Outside JSX, `const next = useCart().total + 1` still reports `FICT-R006`.
