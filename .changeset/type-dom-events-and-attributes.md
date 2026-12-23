---
'fict': minor
'@fictjs/runtime': minor
'@fictjs/compiler': minor
'@fictjs/router': minor
---

Correct the public types that rejected documented code under `tsc --strict`.

- Event handlers receive `JSX.TargetedEvent`: `currentTarget` has the type of the element with the handler, so `onInput={e => (name = e.currentTarget.value)}` type checks. `target` has it as well for `<input>`, `<textarea>`, the value events of a `<select>` and events that do not bubble. Elsewhere it is an `Element`.
- `$async(context => …)` and `createAsyncMemo(context => …)` infer the result of a producer that uses its context.
- `JSX.IntrinsicElements` covers the elements, events and attributes of the DOM library, among them `innerHTML`, `dangerouslySetInnerHTML`, `onDoubleClick`, capture and passive handlers, form overrides of submit buttons, SVG and MathML. Optional attributes accept `undefined` with `exactOptionalPropertyTypes`, and `class` and `style` accept `false`.
- `Component` and `lazy()` accept props that are declared as an `interface`. `<Fragment key={id}>` type checks. The `reset` argument of an `ErrorBoundary` fallback is always present, and the `fallback` of `Suspense` is optional.
- The start function of `useTransition` accepts callbacks with any result.

`onDoubleClick` now listens to `dblclick`. It listened to an event that no browser dispatches. SVG elements accept every presentation attribute in its React spelling, such as `letterSpacing` and `pointerEvents`.

Some code needs a change:

- A component that calls a handler from element props with a plain DOM event, as in `props.onKeyDown?.(event)` with `event: KeyboardEvent`, declares the event as `JSX.TargetedEvent<HTMLInputElement, KeyboardEvent>`.
- `RefCallback` receives `null` when the element is removed, as it always did at run time.
- `<portal>` is no longer an element. It never had a meaning; use `createPortal`.
