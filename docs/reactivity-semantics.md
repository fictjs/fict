# Fict Reactivity Semantics

This document defines the semantic contract between Fict developers and the compiler. It explains **"when you write this, Fict does that"** — the predictable rules that govern how your code behaves.

For fail-closed CI boundaries and unsupported/fallback classifications, see `docs/reactivity-guarantee-matrix.md`.

Note: examples that pass reactive values directly to arbitrary function arguments (for example
`someFn(count)`) illustrate lowering semantics. With default `strictGuarantee: true`, those
patterns surface `FICT-S002`/`FICT-R002` as build errors unless you pass explicit getters/snapshots
or intentionally opt out in a non-production build (`strictGuarantee: false`). Unshadowed globals
that only read their arguments are exempt, and so are proven primitive arguments: `String`, `Number`, `Boolean`, `parseInt`,
`parseFloat`, `isNaN`, `isFinite`, the `Math` functions and `console` output methods. Production
compilation (`NODE_ENV=production`) force-enables `strictGuarantee`.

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

A reassigned `let` or `var` is ordinary storage. When one of its writes reads reactive state, the
stored value is a one-time snapshot. Reading that local from a reactive consumer reports
`FICT-R006` under the default `strictGuarantee`, because the consumer would never see a new value.
Reactive consumers are JSX children and attributes other than event handlers and `ref`,
`$memo`/`$effect` callbacks, a component's returned value, a value a hook returns unchanged
(directly or in a returned object or array literal), and derived `const` values those consumers
read. The rule covers straight-line assignments, loop accumulation and writes from synchronous
callbacks such as `forEach`. Locals read only by setup code or event handlers keep ordinary
JavaScript semantics, and so do snapshots taken with `untrack(() => value)`.

```js
let total = 0
for (const item of items) total += item.price // FICT-R006 when {total} is rendered
const total = items.reduce((sum, item) => sum + item.price, 0) // live derived value
```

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
- Unknown callback hosts and async boundaries are not part of this guarantee. Passing a reactive
  closure to an arbitrary function, object callback slot, or `Promise.then` / `catch` / `finally`
  surfaces `FICT-R002` / `FICT-R005` under default `strictGuarantee: true`.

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

With default `strictGuarantee: true`, arbitrary call-site expansion is fail-closed when the compiler
cannot prove the boundary is safe. Passing reactive state or derived values to an unknown function
can surface `FICT-S002` or `FICT-R002`. To pass a one-time value, use `untrack(() => count)`.
For live updates, keep the call inside a supported Fict or iterator callback. A proven primitive value is a
copy the callee cannot keep or mutate, so `fmt(count)` and `fmt(count + 1)` are accepted for any
callee. Primitive coercions, `Math` functions and `console` output methods read their arguments
without keeping them, so `String(count)` or `console.log(count)` is accepted for any value.

To give a hook in the same module a live value, pass a getter: `useDouble(() => count)`.
This is accepted when the hook only calls the getter from a function or object getter it
returns, or from a top-level `$memo` or `$effect` callback, so every read stays tracked.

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

Yes, but be aware that only synchronous reads in the first tick establish dependencies:

```js
$effect(async () => {
  console.log(count)  // tracked
  await fetch(...)
  console.log(other)  // NOT tracked (after await)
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
