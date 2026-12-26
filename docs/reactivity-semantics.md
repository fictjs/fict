# Fict Reactivity Semantics

This document defines the semantic contract between Fict developers and the compiler. It explains **"when you write this, Fict does that"** — the predictable rules that govern how your code behaves.

For fail-closed CI boundaries and unsupported/fallback classifications, see `docs/reactivity-guarantee-matrix.md`.

Note: `strictGuarantee` is on by default, and production compilation (`NODE_ENV=production`)
force-enables it. A strict build fails when a value on the screen would silently stop following
state. Code that stays live builds, even if the compiler cannot see all of it. Passing a reactive
value or closure to a function of another module is such code: the compiler adds a hint
(`FICT-S002`, `FICT-R002` or `FICT-R005` with the severity Info) and the build succeeds.

## Core Principle: Getter-Based Reactivity

Fict's compiler transforms all reactive value access into **getter calls**. This single principle solves most "implicit semantics" problems elegantly:

```js
// Source
let count = $state(0)
console.log(count)

// Compiled (conceptual)
const count = createSignal(0)
console.log(count()) // ← getter call
```

---

## Rule 1: Derived Values Are Memoized

Any binding that depends on reactive state becomes a memo accessor by default, whether or not it flows to JSX, effects, events, or plain functions. The compiler may inline a safe, straight-line single-use memo when `optimize` and `inlineDerivedMemos` are enabled, but the semantics remain memoized. Set `inlineDerivedMemos: false` to preserve user-named implicit memos. If you need a concrete memo node regardless of optimization, use `$memo`.

| Pattern               | Outcome                                                                                |
| --------------------- | -------------------------------------------------------------------------------------- |
| `const x = count`     | memo accessor (`x()`)                                                                  |
| `const x = count * 2` | memo accessor                                                                          |
| `const x = a + b`     | memo accessor if a/b reactive                                                          |
| `let x = count * 2`   | memo accessor when not reassigned                                                      |
| `var x = count * 2`   | memo accessor for an unconditional single declaration without pre-initialization reads |

A `var` that can be read before initialization (including through a hoisted function), is redeclared or reassigned, or has a conditional initializer retains ordinary hoisted storage. Declare a derived value with `const` or `let` before its uses when you need reactive behavior in these cases.

A top-level statement that does nothing except assign locals runs again when the state changes. The
locals stay live wherever JSX, closures, `$memo` or `$effect` read them:

```js
let label = 'Save'
if (busy) label = 'Saving' // live

let total = 0
for (const item of items) total += item.price // live

let config = {}
try {
  config = JSON.parse(text) // live
} catch {
  config = { invalid: true }
}
```

This works for `if`, `switch`, loops and `try` when each assigned local is declared with `let` in the
same component or hook before the statement, and no other statement assigns it. The statement may not
return, await, call a hook, have a visible effect or throw an error that it does not catch. Setup
itself runs once, so it may not read the locals afterwards: write `$memo(() => label + '!')` instead of
`const text = label + '!'`, and let a hook return a getter (`get label() { return label }`) instead of
`{ label }`. Event handlers, listeners and cleanup code may read the locals. They get the value of the
moment they run, and the cleanup of an effect gets the value that the effect read.

Any other reassigned `let` or `var` is ordinary storage. When one of its writes reads reactive state,
or runs only under a reactive condition, the stored value is a one-time snapshot. Reading that local
from a reactive consumer reports `FICT-R006` under the default `strictGuarantee`, because the
consumer would never see a new value.
Reactive consumers are JSX children and attributes other than event handlers and `ref`,
`$memo`/`$effect` callbacks, a component's returned value, a value a hook returns unchanged
(directly or in a returned object or array literal), and derived `const` values those consumers
read. The rule covers straight-line assignments, assignments that read the local itself
(`p = Math.min(p, 100)`), short-circuit and ternary assignments (`active && (cls = 'on')`), and writes
from synchronous callbacks such as `forEach`. Locals read only by setup code or event handlers keep
ordinary JavaScript semantics, and so do snapshots taken with `untrack(() => value)`.

```js
let price = item.price * count
price = Math.min(price, 100) // FICT-R006 when {price} is rendered
const price = Math.min(item.price * count, 100) // live derived value
```

### When A Derived Value Runs

A derived value runs when something first reads it, and again when its inputs changed since the last
read. A handler or `onDestroy` can be the first reader and gets the current value. The declaration
alone does not run anything, so it must not be what starts a timer or a subscription:

```js
const timer = setInterval(tick, delay) // FICT-M003: never starts
onDestroy(() => clearInterval(timer))

$effect(() => {
  const timer = setInterval(tick, delay) // starts again for every `delay`
  return () => clearInterval(timer)
})
```

To start it once with the first `delay`, read the state with `untrack(() => delay)`. A declaration that
setup uses, as in `const socket = new WebSocket(url); socket.onmessage = show`, does run, but a new
`url` opens another socket and leaves the old one open. Use `$effect` for it as well.

### When An Effect Runs

`$effect` works on the finished DOM. It first runs when the component's elements are mounted and refs
are set. After a change of state that it read, it runs again when the DOM shows that change:

```js
const list = createRef()

$effect(() => {
  // The new rows are in the list already.
  list.current.scrollTop = rows.length * rowHeight
})

return (
  <ul ref={list}>
    {rows.map(row => (
      <li key={row.id}>{row.text}</li>
    ))}
  </ul>
)
```

- Effects and `onMount` callbacks run in source order, after those of child components.
- Setup has finished when an effect starts, so the effect reads the last value that setup gave to a
  plain local.
- The initial DOM and synchronous server HTML reflect setup values. On the client, changes made
  by a mount effect update the DOM and refs before the next effect runs.
- `createEffect` calls its callback at once, before the elements exist.

An effect subscribes to what each run reads. A run that only finds no element reads no state, so nothing
runs the effect again. That matters when state decides whether the element is rendered:

```js
$effect(() => {
  if (!panel.current) return
  panel.current.scrollTop = offset // FICT-R005: not read while the panel is closed
})

$effect(() => {
  if (!open || !panel.current) return // `open` runs the effect again
  panel.current.scrollTop = offset
})

return <div>{open && <div ref={panel} />}</div>
```

### Setup Writes

Setup runs once, but a derived value runs again when its inputs change. A strict build accepts a
setup write only when both orders give the same result:

- A derived declaration keeps the value that each plain local had when the declaration ran. A later
  `offset = 10` does not change `const position = index + offset`.
- Statements that only edit a derived array, object or collection run together with its derivation,
  as long as nothing read it before. `const sorted = [...items]; sorted.sort()` sorts every new
  copy.
- Every other edit runs once. `FICT-R006` reports it when a reactive consumer reads the container
  and the edit depends on reactive state, or when a derived value already read the container. It
  also reports a derived value that changes a local declared outside it, because each run would
  continue from the previous result.
- An edit counts for every local that shares the container: another name for it, an object that
  holds it, a part taken from it, or a function that reads it. Variables of the module and storage
  that a factory function keeps for its methods follow the same rules when a component writes them
  during setup.
- A callback counts as an edit when it writes state into the items it receives, as in
  `each(rows, row => { row.active = row.id === selected })`. Compute new items instead:
  `const shown = rows.map(row => ({ ...row, active: row.id === selected }))`.
- A setup statement that reads state, such as `track(count)`, runs again after every change. It is
  reported when each run builds on the previous one or undoes what a later statement stored, and a
  consumer shows the result.
- Storage that only one local function uses is accepted when no later call can tell that an earlier
  one ran. Caches keyed by their arguments, a remembered last argument and result, and scratch
  buffers that every call empties qualify. A running total does not.
- Replacing a component's props with a copy (`props = { size: 'md', ...props }`) reports
  `FICT-R006`, because later reads use the copy. `props = mergeProps({ size: 'md' }, props)` and
  `const merged = { size: 'md', ...props }` stay live.

```js
const sorted = [...items]
sorted.sort((a, b) => a.price - b.price) // runs again for every new `items`

const seen = new Set()
seen.add(id) // FICT-R006 when `seen` is rendered
const seen = new Set([id]) // live derived value
```

A `const` whose initializer is itself an assignment (`const result = (total = count)`) keeps the
value of setup, because running it again would repeat the write. It reports `FICT-R006` when a
reactive consumer reads it.

### Code The Compiler Does Not Follow

A call in setup becomes live through the state that its arguments read. `const label = format(count)`
runs again for every `count`, whatever `format` does. A closure hides the state:

```js
const label = format(() => count) // FICT-R006 when {label} is rendered
```

Setup runs this once, and the compiler cannot see what `format` reads. The same is true for methods
and fields of a class declared in the component, generators, functions and getters taken from the
result of a hook, and local factories that cache what a getter returned. Say explicitly what you
want:

```js
const label = $memo(() => format(() => count)) // live
return <p>{format(() => count)}</p> // live
const first = untrack(() => format(() => count)) // the value of setup
```

Some calls need nothing of this, because their result does not depend on what the closure reads:
callbacks that return nothing (`const stop = poll(() => { save(count) })`), the wrappers of functions
named `debounce` and `throttle`, and local functions that only call the closure later
(`const make = get => () => get() * 2`).

The compiler follows functions of the same file. A function that only computes its result gives you
a derived value. A function that also changes something outside of itself runs once, where setup
calls it:

```js
const sum = (list, f) => list.reduce((total, item) => total + f(item), 0)
const total = sum(rows, row => row.price * rate) // live derived value

const listeners = new Set()
function listen(f) {
  listeners.add(f)
  return () => listeners.delete(f)
}
const stop = listen(() => save(count)) // runs once; `save` receives the current value

const cache = new Map()
function remember(key, f) {
  if (!cache.has(key)) cache.set(key, f())
  return cache.get(key)
}
const label = remember('label', () => count * 2) // FICT-R006 when {label} is rendered
```

The same holds for a closure that an object or a class of the file keeps: `bus.on(() => count)` is
accepted, but `const first = bus.emit()` in setup reports `FICT-R006` when `emit` returns what the
closure answered.

Two cases look live and are not reported:

- An object of another module that received the closure in an earlier call, as in
  `queue.add(() => count); const first = queue.run()`. The hint at the closure is the only sign.
- A variable of the module that a derived value changes, or that setup changes after a derived value
  has read it. Keep such values in the component, where the compiler checks them.

### Hook Results

A hook runs once for each caller. What its `return` hands over decides whether callers see later
changes:

- State, stores and derived `const` values that are returned unchanged stay live. They can be the
  whole result or members of one returned object or array.
- A value computed in the `return` itself is a one-time value. `return count * 2`,
  `return { label: format(count) }` and `return items.map(render)` report `FICT-H002`. Assign the
  value to a `const` first and return the `const`.
- The hook selects its result once. `if (count > 9) return a; return b` and
  `return ready ? a : b` report `FICT-H002` when the condition is reactive. Derive the selected
  value in a `const` instead. A guard that throws, or branches that return the same local, are
  accepted.
- `return count()` asks for the current value on purpose and is a plain value. An accessor that
  `createMemo` or `useContextAccessor` created is always read with a call, so `return theme()`
  reports `FICT-H002`. Return `theme`, or a `const` that holds `theme()`.

A caller keeps the accessors live by declaring the result, a destructured member, or one selected
member: `const { total } = useCart()` and `const total = useCart().total` both work. An expression
that calls the hook and reads the accessor in one step, such as `useCart().total + 1` or
`useContextAccessor(Theme)().color`, reads it only during setup and reports `FICT-R006`. In JSX the
same expression stays live: the hook still runs once, during setup, and JSX reads the accessor again.

Functions and getters are different from accessors. `const { total } = useCart()` with
`total: () => sum(items)` gives you a function that reads the current value each time it runs, so
`{total()}` in JSX, `$memo(() => total())`, `$effect`, event handlers, and `untrack(() => total())`
work cleanly, while `const sum = total()` in setup keeps a one-time snapshot and reports `FICT-R006`.
Module metadata schema 3 publishes these reactive reader functions—both for exported module helpers
(such as `export function currentRoute() { return hash().slice(1) }`) and for hook-returned
functions—so importing modules fail closed with the same `FICT-R006` diagnostic instead of silently
freezing when a function is moved to another file.

The result itself can have other names (`const same = cart`) and can be returned from another hook.
It cannot be passed on as a whole, because the receiver would get accessor functions instead of
values. `<Summary cart={cart} />`, `format(cart)` and `{ ...cart }` report `FICT-H002` when `cart`
contains accessors. Pass the members, or let the hook return a `$store`.

A hook without state of its own that is only called in its own file, such as
`const useDouble = value => value * 2`, runs again when its arguments change. These rules do not
apply to it.

```js
function useCart() {
  let items = $state([])
  const total = items.reduce((sum, item) => sum + item.price, 0)
  return { items, total } // live
  // return { total: items.length } // FICT-H002
}
```

### Context Values

`useContext(Cart)` in setup returns the current value of the nearest Provider. When that Provider
gets another `value`, it renders its children again and setup runs with the new value. This creates
the DOM nodes and the state of the children anew.

`useContextAccessor(Theme)` keeps them. It returns a function that reads the current value, and what
setup takes from that value is derived: after `const theme = useContextAccessor(Theme)`,
`const { color } = theme()` and `if (!theme()) return null` follow the Provider.

State that only a function or getter of the value reads does not change the value:

```jsx
function CartProvider(props) {
  let items = $state([])
  return <Cart.Provider value={{ total: () => sum(items) }}>{props.children}</Cart.Provider>
}

function CartTotal() {
  const { total } = useContext(Cart)
  // const shown = total() // FICT-R006: setup keeps the first result
  return <p>{total()}</p> // live
}
```

Use JSX or `$memo(() => total())`. The same is true for a `$store` as the value: in setup,
`const { user } = useContext(Session)` reads `user` once, while `session.user` in JSX is live. With
`value={{ items, total: () => sum(items) }}`, every change of `items` makes another value, so setup
may call `total()`. The compiler reports this when the Provider or the default value of the context
is in the same file.

### Example

```js
// Source
let count = $state(0)
const doubled = count * 2
const tripled = count * 3

console.log(tripled) // tripled is a memo accessor
return <div>{doubled}</div>
```

### Snapshots (opt-in)

Use `untrack` from `fict` to capture a value during setup. Calling the state getter inside
a derived declaration still records a dependency.

```js
const live = count() // updates with count
const snap = untrack(() => count) // retains the setup value
```

### Opting out (explicit memo)

If you want to disable automatic memoization for a file/function, use the directive `"use no memo"`. In that mode, derived values are lowered as plain getters/expressions and you can opt in to caching with `$memo`:

```js
// "use no memo"

const doubled = count * 2 // no auto memo
const cached = $memo(() => count * 2) // explicit memo
```

---

## Rule 2: Closures Always Read Latest Value

Closures that capture reactive values are transformed to read via getter. The closure itself remains **stable** (no recreation).

```js
// Source
let count = $state(0)
const onClick = () => console.log(count)

// Compiled (conceptual)
const onClick = () => console.log(count()) // reads latest value each call
// onClick reference is stable — never recreated
```

### Implications

- Event handlers are stable references
- No need for `useCallback` or `stableCallback`
- Each handler invocation reads the current value
- A closure that goes to other code, such as `subscribe(() => count)`, reads the current value
  whenever that code runs it
- An `$effect` or `$memo` callback subscribes only to what it reads while it runs. A state that is
  read only after an `await`, or only in a function passed to `setTimeout` or `.then()`, does not run
  the callback again. `FICT-R005` reports this as an error; read the state into a local first
- An `$effect` runs after the DOM update; see [When An Effect Runs](#when-an-effect-runs)

---

## Rule 3: Call-Site Expansion

Function arguments expand to getter calls at the call site. **No cross-function analysis needed.**

```js
// Source
function compute(x) {
  return x * 2
}
let count = $state(0)
const result = compute(count)

// Compiled (conceptual)
function compute(x) {
  return x * 2
} // unchanged
const result = compute(count()) // getter called at call site
```

### Why This Works

The callee receives a plain value. Reactivity is handled by the caller expanding the getter. This is simpler and more predictable than trying to infer purity across function boundaries.

The call runs again when an argument changes, so its result stays live for every callee. What the
compiler cannot check is whether the callee keeps an object it receives or changes it in place. When
the argument is not a proven primitive, a hint (`FICT-S002` or `FICT-R002`) says so. The build
succeeds. To pass a one-time value, use `untrack(() => count)`.

Two kinds of calls read their argument only once, and `FICT-S002` reports them as errors: a hook with
state of its own that receives a reactive value, and `createPortal` with a target from state.

To give a hook in the same module a live value, pass a getter: `useDouble(() => count)`.
The hook should read it in a function or object getter that it returns, or in a `$memo` or `$effect`
callback, so every read stays tracked. A value that the hook computes from the getter once, as in
`const first = get()`, reports `FICT-R006` when a reactive consumer shows it.

---

## Rule 4: Props Destructuring Stays Reactive

Destructured props are automatically converted to reactive getters via `prop`.

```js
// Source
function Component({ count, name }) {
  const doubled = count * 2
  return (
    <div>
      {name}: {doubled}
    </div>
  )
}

// Compiled (conceptual)
function Component(__props) {
  const count = prop(() => __props.count)
  const name = prop(() => __props.name)
  const doubled = createMemo(() => count() * 2)
  // ...
}
```

### Key Point

Destructuring props **does not** create snapshots. Each destructured field becomes a reactive getter that tracks the parent prop.

When a parent adds or removes keys through a reactive JSX spread, the rest in
`function Field({ label, ...rest })` follows those changes. Forwarding `rest` with
`<input disabled {...rest} />` restores `disabled` when the parent drops its override.

---

## Rule 5: Property Granularity (Coarse for `$state` objects)

`$state` returns a plain signal accessor. Any property read (static or dynamic) depends on the entire signal value.

| Access Pattern          | Tracking Granularity      |
| ----------------------- | ------------------------- |
| `obj.a.b`               | Coarse (tracks whole obj) |
| `obj[dynamicKey]`       | Coarse (tracks whole obj) |
| `Reflect.get(obj, key)` | Coarse (tracks whole obj) |

Shape analysis may narrow dependency bookkeeping for compiler memos, but invalidation still happens at the whole-signal level. For per-property tracking, use `$store` rather than `$state` objects. `$store` is the public API for direct mutation; internal `createStore` is compiler/resume infrastructure and should not appear in application code.

---

## Rule 6: Control Flow Is Native JavaScript

Fict supports native JS control flow — no special components needed.

```js
// This works exactly as expected
let show = $state(true)
let items = $state([1, 2, 3])

return (
  <div>
    {show && <Panel />}
    {items.map(item => (
      <Item key={item.id} data={item} />
    ))}
  </div>
)
```

A `try` statement that only assigns locals runs again and handles later errors as well. Around JSX or
a derived `const`, `try`/`catch` only handles the errors of the first run. An error after a later
change goes to the nearest `ErrorBoundary`.

Control flow conditions that read reactive values automatically trigger re-evaluation when those values change. This is done by wrapping reactive tests in effects/scopes so updates are scheduled through the reactive system (not by re-running the function ad hoc).

---

## Compilation Before/After Reference

### Basic Derived Value

```js
// Source
let count = $state(0)
const doubled = count * 2
return <div>{doubled}</div>

// Compiled
const count = __fictUseSignal(__fictCtx, 0)
const doubled = __fictUseMemo(__fictCtx, () => count() * 2)
// ... bindText(node, () => doubled())
```

### Event Handler

```js
// Source
let count = $state(0)
const handleClick = () => count++

// Compiled
const count = __fictUseSignal(__fictCtx, 0)
const handleClick = () => count(count() + 1)
// handleClick is stable — defined once
```

### Conditional Rendering

```js
// Source
let show = $state(true)
return show ? <A /> : <B />

// Compiled
// Fict generates efficient conditional that only
// swaps components when show() changes
```

### List Rendering

```js
// Source
let items = $state([...])
return items.map(item => <Li key={item.id}>{item.name}</Li>)

// Compiled
// Fict generates keyed list reconciliation
// Each item access becomes item() getter
```

---

## Quick Reference: What Works

| Pattern                | Support | Notes                               |
| ---------------------- | ------- | ----------------------------------- |
| `const x = count`      | ✅      | Memo accessor (`x()`)               |
| `if (a) label = 'b'`   | ✅      | Live when it only assigns locals    |
| `const { x } = props`  | ✅      | Auto-converted to prop getter       |
| `obj.a.b.c`            | ⚠️      | Coarse tracking for `$state` object |
| `obj[dynamicKey]`      | ⚠️      | Coarse tracking (whole object)      |
| `compute(count)`       | ✅      | Expanded at call site               |
| `() => count`          | ✅      | Reads latest via getter             |
| `arr.map(x => <Li />)` | ✅      | Key required; warns if missing      |
| `if (count > 0) {}`    | ✅      | Native control flow                 |
| `$state` in loop       | ❌      | Compile error                       |
| `$effect` in nested fn | ❌      | Compile error                       |

---

## FAQ

### Q: Why isn't my variable updating?

A derived `const` updates when its dependencies change. Check whether the value came from a
reassigned local or an explicit snapshot. For example, this interval always logs the setup value.

```js
const snap = untrack(() => count)
setInterval(() => console.log(snap), 1000) // logs the captured value
```

### Q: Will my event handler recreate on every render?

No. Fict transforms reactive reads inside handlers to getter calls. The handler function itself is defined once and remains stable.

### Q: How do I opt out of tracking?

Use `untrack()`:

```js
$effect(() => {
  const value = untrack(() => count) // reads count without tracking
  console.log(value)
})
```

### Q: How do I opt out of automatic memoization?

Use the directive `"use no memo"` at the top of a file or function, then wrap any derived value you want cached with `$memo`/`createMemo`.

### Q: How do I force a memo node even when the compiler would inline it?

Use `$memo` explicitly to keep a user-named derived value as a memo.

### Q: What about `obj[key]` performance?

Dynamic property access tracks the whole object. If this causes too many updates, consider:

1. Using static property access where possible
2. Restructuring data to avoid dynamic keys in hot paths

### Q: Can I use async/await in effects?

Yes, but only reads before the first `await` establish dependencies. `FICT-R005` reports a state that
the effect reads only after it:

```js
$effect(async () => {
  const query = text // tracked
  await fetch(...)
  console.log(query) // the value that started this run
  console.log(other) // FICT-R005: `other` is not tracked
})
```

---

## See Also

- [compiler-spec.md](./compiler-spec.md) — Detailed compiler transformation rules
- [diagnostic-codes.md](./diagnostic-codes.md) — Warning and error code reference
- [architecture.md](./architecture.md) — Runtime and compiler architecture

## Custom element attributes and properties

Custom elements use an existing DOM property (including a registered custom setter) when one is available. A kebab-case name can resolve to an existing camelCase property. Otherwise primitive values are attributes with their authored names; `data-*`, `aria-*`, and `is` always remain attributes. Objects and functions use properties so their identity is preserved. `attr:name` and `prop:name` explicitly select either behavior.

Register custom elements before rendering so their setters are available for the initial bindings. Templates containing custom elements are imported into the rendering document before bindings execute. A static `is="custom-button"` on a built-in element is also supplied when the VNode backend creates that element. Both backends preserve the `is` attribute.
