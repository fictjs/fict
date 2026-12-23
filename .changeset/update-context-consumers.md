---
'@fictjs/runtime': patch
'@fictjs/compiler': patch
---

Update every component that reads a context during setup. `const theme = useContext(Theme)` kept its first value when the component was in a list row, in a condition inside an element (`<div>{open && <Panel />}</div>`), in the children that a provider component puts into an element, or created through a variable (`<Is />`). The Provider renders its children again for these components now, as it did for all others. That creates their DOM nodes and state anew, so use `useContextAccessor()` or a `$store` for a value that changes often.

Keep what setup takes from `useContextAccessor()` live. After `const theme = useContextAccessor(Theme)`, a component kept the first value of `const { color } = theme()`, `const color = theme().color` and `const label = () => theme().name; const text = label()`. The text `{useContextAccessor(Theme)()}` did not update either. The same holds for accessors that a hook creates in its `return` or takes from another hook, as in `const useTheme = () => useContextAccessor(Theme)`. `if (!theme()) return null` is accepted for the accessor of a custom hook and for `createMemo`.

Report `FICT-R006` when setup keeps what a function or getter of a context value answered, as in `const total = cart.total()`, or a member of a `$store` that is the value. State that only such a function reads does not change the value, so the result stayed at its first value. Call the function in JSX or `$memo`. The Provider or the default value has to be in the same file, and a value that changes together with that state is accepted. The same report now covers functions that a hook takes from another hook, `useCart() ?? empty`, and an accessor that setup creates and reads in one step (`useContextAccessor(Theme)().color`). It checks hooks that are one expression, such as `const useBeta = () => useContext(Flags).beta`, and computed members, too. A hook that returns `theme()` instead of `theme` reports `FICT-H002`.

Accept `useContext` from `fict/advanced` after an early return and in `$memo` and `$effect`, as from `fict`.
