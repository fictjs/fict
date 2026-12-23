---
'@fictjs/compiler': minor
'@fictjs/vite-plugin': minor
---

Accept ordinary code under the default `strictGuarantee` and report only code whose output would keep an old value.

These shapes compile now, because they stay live:

- Reactive values and closures passed to functions the compiler does not follow: `formatPrice(props.price)`, `save(user)`, `localStorage.setItem(key, theme)`, `subscribe(() => count)`. `FICT-S002`, `FICT-R002` and the escape form of `FICT-R005` are hints with the severity `info`. Proven primitives report nothing, and the Vite plugin passes on which expressions TypeScript knows to be primitive.
- Native element spreads such as `<input {...rest} />`, reads through dynamic keys, and methods whose built-in name only reads (`text.trim()`, `rows.map(...)`). `FICT-J003`, `FICT-H` and `FICT-M` are hints for them.
- `$memo` callbacks and derived values that call unknown functions, throw, read `localStorage` or edit containers they create. `FICT-M003` reports visible side effects only.
- A top-level `if`, `switch`, loop or `try` that only assigns `let` locals. The locals stay live in JSX, closures, `$memo` and `$effect`, and cleanup code reads their current value.
- Helpers of the same file that are called several times, with plain and with reactive arguments.
- Other names of a hook result (`const same = cart`) and copies of its members.

These shapes report an error now, because they show an old or a wrong value:

- `FICT-R005`: an `$effect`, `$memo` or `$async` callback reads a state only after an `await` or in a deferred callback, or the comparison of `createSelector` reads it.
- `FICT-R006`: setup keeps the result of code that received a closure over state (`const label = format(() => count)`), or of a function taken from a hook result. Use `$memo(() => ...)`, call it in JSX, or take a snapshot with `untrack`.
- `FICT-R006`: functions of the same file that store what a closure over state answers, as a cache does, and closures that setup runs after such a function stored them.
- `FICT-R006`: values and closures that setup stores in an object or a class instance and reads back through a method.
- `FICT-R006`: callbacks that write state into the items they receive, setup statements that repeat or undo a change when they run again, and objects with a one-time reactive field that are passed on as a whole.
- `FICT-H002`: a hook result with accessors that is passed on as a whole, as in `<Summary cart={cart} />`. Pass the members, or return a `$store`.
- `FICT-M`: in-place changes of state that a hook returned.
- `FICT-M003`: a derived declaration that should start a timer, a connection or a subscription, but never runs, because only cleanup code or an event handler reads it: `const timer = setInterval(tick, delay); onDestroy(() => clearInterval(timer))`. Make the call in `$effect`.

`warningsAsErrors: true` covers warnings but not hints. Name a code to enforce it: `warningLevels: { 'FICT-S002': 'error' }`.
