---
'@fictjs/runtime': patch
---

Let the cleanup of an effect read a prop or a derived value that nothing read before. `$effect(() => { …; return () => onLeave(id) })` got `undefined` for both props when the effect ran again, and threw "onLeave is not a function".
