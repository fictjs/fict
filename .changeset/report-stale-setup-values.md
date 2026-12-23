---
'@fictjs/compiler': patch
---

Stop accepting setup code whose result silently stays at its first value under the default `strictGuarantee`. These shapes now stay live or report an error:

- Assignments that read the local itself (`let p = n * 60; p = Math.min(p, 100)`), short-circuit and ternary assignments (`active && (cls = 'on')`), and a `const` initialized by an assignment report `FICT-R006`. Returning such a local from a hook no longer crashes the caller in opt-out builds.
- Setup edits of arrays, objects, `Set`, `Map` and `Date` run again with the derived container that they edit. Edits that cannot do so report `FICT-R006`, also when the consumer reads the container through another local, a helper function, a class, a factory or a module variable. Caches that return the same value with and without an earlier call are accepted.
- `props = { size: 'md', ...props }` reports `FICT-R006`; `props = mergeProps({ size: 'md' }, props)` stays live.
- A hook result that the `return` computes from reactive state, or that a reactive condition selects, reports `FICT-H002`. Return a derived `const` instead. `const total = useCart().total` is now live, and an expression that calls a hook and reads its accessor in one step reports `FICT-R006`.
- A loop whose head calls a function that reads state follows the rules of a loop that reads it directly: `for (const item of visible()) rows.push(<Row item={item} />)` reports `FICT-R006`, and `for (const item of visible()) total += item.price` stays live in JSX.
- A local alias of a callback prop calls the callback (`const run = onRun; run(value)`); it called the prop accessor before in opt-out builds.
- A derived value keeps the plain locals that it read during setup, and values that a local function reads from a module `$store` stay live.
