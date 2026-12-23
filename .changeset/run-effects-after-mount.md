---
'fict': minor
'@fictjs/runtime': minor
'@fictjs/compiler': minor
---

Run `$effect` after the DOM. The first run now starts when the component's DOM is mounted and its refs are set, in one order with `onMount`. After a change, the effect runs again once the DOM shows that change. Before, the first run was part of setup. Refs were empty then, so an effect that starts with `if (!ref.current) return` subscribed to nothing and never ran again.

What changes for existing code:

- State that the first run writes is not part of the first DOM or of synchronously rendered server HTML. It appears right after the mount. Compute such values during setup.
- An effect reads the last value that setup gave to a plain local, not the value at the place of the effect.
- Effects of suspended content start when the content is shown.
- `createEffect`, and setup statements that read state such as `console.log(count)`, still run at once.

The compiler calls two new runtime helpers, `__fictUsePostEffect` and `createPostEffect`, so update `fict`, `@fictjs/runtime` and the compiler together. Packages that an older compiler built keep running with their old timing.

`FICT-R005` now also reports an error when an `$effect` reads state only after it found the element of a `ref`, and state decides whether that element is rendered. Read the condition first: `if (!open || !panel.current) return`. For `createEffect`, which runs before the elements exist, it reports every such ref of the component.
