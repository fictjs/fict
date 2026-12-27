# Diagnostic Codes Reference

This document provides detailed explanations for Fict compiler diagnostics. Each entry includes:

- **Why** — What triggered this diagnostic
- **Impact** — How it affects runtime behavior
- **Fix** — Recommended solutions

Codes surface at compile time and via `@fictjs/eslint-plugin` where applicable.
Some diagnostics are compiler-only, some are lint-only, and a few are reserved for future checks.
The machine-readable status and integration rules live in
[`diagnostics/registry.json`](../diagnostics/registry.json); CI requires every heading below to be
active and producer-backed, and prevents retired codes from returning to official integrations.

---

## Props (FICT-P\*)

### FICT-P001: Props destructuring fallback

**Severity:** Error (default)

**Why:** Destructuring props with unsupported patterns triggers a fallback.

**Impact:** Reactivity may be lost — the compiler falls back to plain destructuring (snapshot) for those patterns.

**Fix:** Use simple destructuring patterns:

```js
// Preferred
const { name, count } = props

// Avoid (triggers fallback)
const {
  user: { name },
} = props
const { count = 0 } = props
```

### FICT-P002: Array rest in props destructuring

**Severity:** Error (default)

**Why:** Rest patterns in array destructuring cannot be statically analyzed for reactivity.

**Impact:** The compiler falls back to plain destructuring; reactivity for those bindings is not preserved.

**Fix:** Destructure specific indices or use explicit array access.

### FICT-P003: Computed property in props

**Severity:** Error (default)

**Why:** Dynamic property names in destructuring (`{ [key]: value }`) cannot be statically tracked.

**Impact:** The compiler falls back to plain destructuring; reactivity for that binding is not preserved.

**Fix:** Use static property access where possible:

```js
// Fine-grained
const value = props.name

// Computed destructuring (triggers P003)
const key = 'name'
const { [key]: value } = props
```

### FICT-P004: Nested props destructuring fallback

**Severity:** Error (default)

**Why:** Nested destructuring patterns require conservative handling.

**Impact:** Some nested patterns may fall back to non-reactive bindings. Prefer direct prop access or `prop(...)` for nested values.

**Fix:** Access nested props directly or use `prop`:

```js
// Prefer
const name = props.user.name

// Or
const name = prop(() => props.user.name)
```

### FICT-P005: Dynamic props spread

**Severity:** Error (default)

**Why:** Spreading a dynamic props object makes it hard to preserve reactivity for individual keys.

**Impact:** Updates may be coarser than expected.

**Fix:** Use explicit props or `mergeProps(() => source)` for dynamic shapes.

---

## State and placement

### FICT-PLACEMENT-STATE-TARGET: Invalid state binding target

**Severity:** Error

**Why:** The result of `$state` is assigned to a target that cannot own reactive state, such as a
module binding or a non-local assignment target.

**Impact:** The compiler cannot attach the state lifecycle to a component or hook local binding.

**Fix:** Declare the state as a local binding inside the owning component or hook:

```js
// Wrong — mutation outside component scope
let count
function Counter() {
  count = $state(0) // FICT-PLACEMENT-STATE-TARGET
  return <button onClick={() => count++}>Inc</button>
}

// Better — the local binding has an unambiguous owner
function CounterSafe() {
  let count = $state(0)
  const inc = () => count++
  return <button onClick={inc}>Inc</button>
}
```

### FICT-S002: State escapes current scope

**Severity:** Info for the arguments of an ordinary function. Error (default) for stateful hooks and
portal targets, which read their input once.

**Why:** A `$state` variable that may hold an object is passed to a function. The value on the screen
stays live, because the compiled call runs again when the state changes. The compiler only cannot
check whether the function keeps the object or changes it in place, which no setter would notice.
The hint does not affect the build.

A proven primitive argument does not report it: when the component-local state and every
assignment to it keep a primitive, `fmt(count)`, `fmt(count + 1)` or `save(count)` in an event
handler passes a copy.

`JSON.stringify` without a replacer function, `Object.keys`, `Object.getOwnPropertyNames` and
`Array.isArray` read an object state without keeping it, so they do not report it either. The same
is true for unshadowed globals that only read their arguments: `String`, `Number`, `Boolean`,
`parseInt`, `parseFloat`, `isNaN`, `isFinite`, the `Math` functions and the `console` output methods
(`log`, `info`, `warn`, `error`, `debug`, `trace`, `dir`, `table`).

Two calls are errors, because they keep the first value:

- A stateful hook that receives a reactive value. Its state, effects and regions belong to setup and
  cannot be recreated by an inferred memo.
- `createPortal(children, target)` and `createPortal(container, render, createElement)` with a target
  or container that comes from state. The portal stays where it was created.

**Impact:** A stateful hook or a portal ignores later changes. An ordinary function works as
expected unless it changes the object.

**Fix:**

- For live input of a hook, pass a getter, as in `useProfile(() => user)`, and read it in a
  `$memo` or `$effect` of the hook, or in a function that the hook returns
- For an intentional initial value, pass `untrack(() => user)`
- For a portal, render it from a component that is keyed by the target
- To make the hint go away, pass the primitive values that the function needs, for example
  `label(String(user.name))`
- Use `$store` from `fict` for state that several modules share or change in place

```js
let user = $state({ name: 'Ada' })

save(user) // hint: `save` may keep or change the object
save(String(user.name)) // no diagnostic

const { initials } = useProfile(user) // FICT-S002 when `useProfile` has state of its own
const { initials } = useProfile(() => user) // live
```

See the [hook input example](./compiler-spec.md#state--component-only) and the
[complete strict snapshot example](./strict-guarantee-cookbook.md#black-box-function-escapes).

---

## Effects (FICT-E\*)

### FICT-E001: Effect has no reactive dependencies

**Severity:** Warning

**Why:** The compiler found no reactive reads in the effect's synchronous work.

**Impact:** Without a tracked dependency the effect runs once. A synchronous call can subscribe even when its implementation is outside the compiler's view.

**Fix:** Check which values the callback actually reads, including calls into other packages. Use `onMount` only for intentional one-time work.

```js
// Triggers FICT-E001
$effect(() => {
  console.log('Hello') // no reactive reads
})

// Correct
$effect(() => {
  console.log(`Count is ${count}`) // reactive read
})
```

## Memo (FICT-M\*)

### FICT-M001: Memo has no reactive dependencies

**Severity:** Info

**Why:** The compiler found no reactive reads in the memo callback.

**Impact:** Without tracked reads, a memo has no source of updates. A getter or a call into another module can still read a signal synchronously.

**Fix:** Check the callback and the functions it invokes before replacing a memo with a constant. Keep `$memo` if it subscribes to a signal.

The compiler withholds both `FICT-M001` and `FICT-E001` for calls into packages without completed schema 3 reader metadata, and for dynamic calls whose target it cannot establish. An older schema 3 package can describe a top-level function while omitting the record that also exports it. Advice for methods on that record stays suppressed until the library publishes member metadata. Missing metadata alone does not trigger `FICT-R006`. When a third-party reader should update the UI, call it in JSX or inside an explicit reactive callback.

### FICT-M003: Memo contains side effects

**Severity:** Error

**Why:** The file shows that a memoized computation has an effect besides its result: it writes a
binding declared outside, changes an object that already existed, logs, starts a timer or a
request, or writes to the document.

**Impact:** Memos can be re-evaluated at any time when dependencies change. Side effects in memos
lead to unpredictable behavior.

Writes to bindings the memo declares itself are not side effects. A loop may update a local
accumulator, and an array, object or collection that the computation creates may be filled with
`push`, `out[i] = value`, `acc.total = value` or `delete`:

```js
const total = $memo(() => {
  let sum = 0
  for (const item of items) sum += item.price
  return sum
})
```

Copying a container does not copy its elements. `const out = [...rows]; out[0].done = true` changes
an element of `rows` and is reported, while `rows.map(row => ({ ...row }))` creates elements that may
be changed.

The compiler also checks the functions of the file that the computation runs, including
comparators and the callbacks of array methods. When it can prove that an intact array method skips
a callback, the callback body does not contribute effects. For example, `[,].map(fn)` skips the hole
while `[,].find(fn)` visits it. The receiver and arguments are still evaluated, including a
reduction’s initial value.

Code that the compiler cannot see is not reported. `$memo(() => format(count))` with an imported
`format` is accepted, and so are `throw`, `localStorage`, `Math.random()` and `Date.now()`.

A `const` that reads state is a memo as well, and it runs when something first reads it. The code is
also reported for a declaration that should start something, but that nothing reads in time: only
cleanup code releases it, only an event handler uses the timer or connection, or nothing uses it.

```js
const stop = subscribe(id) // FICT-M003: never subscribes
onDestroy(() => stop())
```

**Fix:** Move side effects to `$effect`:

```js
// Wrong
const data = $memo(() => {
  console.log('computing') // FICT-M003
  return count * 2
})

// Correct
const data = $memo(() => count * 2)
$effect(() => console.log(`data changed: ${data}`))
```

---

## Reactive placement

### FICT-PLACEMENT-STATE-CONTROL: State creation in control flow

**Severity:** Error

**Why:** `$state` appears inside a conditional block or loop.

**Impact:** State slots must be created unconditionally to retain stable lifecycle identity.

**Fix:** Move declarations to top level:

```js
// Wrong
if (condition) {
  let x = $state(0) // FICT-PLACEMENT-STATE-CONTROL
}

// Correct
let x = $state(0)
if (condition) {
  // use x
}
```

The same code is used for a state declaration inside a loop. Move the declaration outside the
conditional or loop and only branch on reads of the state.

### FICT-PLACEMENT-EFFECT-CONTROL: Effect creation in control flow

**Severity:** Error

**Why:** `$effect` appears inside a conditional block or loop. `$memo` uses the corresponding
`FICT-PLACEMENT-MEMO-CONTROL` code.

**Impact:** Effect and memo owners would change with the branch or iteration count.

**Fix:** Create the primitive unconditionally, then put the conditional logic inside its callback:

```js
// Wrong
if (enabled) {
  $effect(() => sync(value)) // FICT-PLACEMENT-EFFECT-CONTROL
}

// Correct
$effect(() => {
  if (enabled) sync(value)
})
```

### FICT-PLACEMENT-HOOK-CONTROL: Hook call in control flow

**Severity:** Error

**Why:** A hook-like function is called inside a conditional block or loop.

**Impact:** The hook's state and effect slots would not have stable ordering.

**Fix:** Call the hook unconditionally and branch on its returned values.

### FICT-C003: Nested component definitions

**Severity:** Warning

**Why:** A component function is defined inside another component.

**Impact:** The inner component is recreated on every parent render, losing all state.

**Fix:** Move component definitions to module level:

```js
// Wrong
function Parent() {
  function Child() { ... }  // FICT-C003
  return <Child />
}

// Correct
function Child() { ... }
function Parent() {
  return <Child />
}
```

### FICT-C004: Component missing return

**Severity:** Warning

**Why:** A component function has code paths that don't return JSX.

**Impact:** Renders `undefined`, which may cause runtime errors.

**Fix:** Ensure all code paths return valid JSX or `null`.

---

## JSX (FICT-J\*)

### FICT-J001: Dynamic key expression

**Severity:** Info

**Why:** A list item's `key` prop uses a dynamic expression that may not be stable.

**Impact:** Inefficient reconciliation, potential state loss during reordering.

**Fix:** Use stable, unique identifiers:

```js
// Risky
items.map((item, index) => <Li key={index} />) // FICT-J001

// Correct
items.map(item => <Li key={item.id} />)
```

### FICT-J002: Missing key in list

**Severity:** Warning

**Why:** Elements returned from `.map()` lack `key` props.

**Impact:** Fict cannot efficiently reconcile list updates. May cause incorrect state association.

**Fix:** Add unique `key` props:

```js
items.map(item => <Li key={item.id}>{item.name}</Li>)
```

### FICT-J003: Native element spread may hide unsupported props

**Severity:** Info

**Why:** Spreading props onto a native element (`<div {...props} />`) makes it harder to see which
DOM attributes are passed through.

**Impact:** The spread stays live. Unknown or overly broad props can reach the element, and one
change updates every attribute of the spread. The hint does not affect the build.

**Fix:** Take out the props that the component handles itself and spread the rest, or name the
props when granularity or DOM safety matters:

```js
// Forwards every other prop to the input
function Field({ label, ...rest }) {
  return <input aria-label={label} {...rest} />
}

// Names each prop
;<div id={props.id} title={props.title} />
```

### FICT-J004: `dangerouslySetInnerHTML` with JSX children

**Severity:** Error

**Why:** A native element declares both `dangerouslySetInnerHTML` and renderable JSX children.

**Impact:** DOM lowering would write `innerHTML` and then append child nodes, producing ambiguous and unsafe output.

**Fix:** Use either `dangerouslySetInnerHTML` or JSX children on a native element, never both. Formatting-only multiline whitespace and JSX comments do not count as children; component props are unaffected.

### FICT-J005: JSX spread child

**Severity:** Error

**Why:** JSX spread-child syntax such as `<div>{...items}</div>` has no stable source-level
rendering contract in Fict. This does not affect JSX spread attributes such as `<div {...props} />`.

**Impact:** Lowering the expression as one child or as many children would produce ambiguous
rendering, ownership, and update semantics.

**Fix:** Render the collection explicitly, for example with
`{items.map(item => <Item key={item.id} item={item} />)}`.

---

### FICT-J006: HTML tree changes during parsing

**Severity:** Error

Browsers close a paragraph before block elements such as `div`. Move those elements outside the paragraph. Place dynamically generated table rows inside `tbody` and columns inside `colgroup` so server rendering and hydration use the same element tree.

---

## Regions/Scopes (FICT-R\*)

### FICT-R002: Scope escape detected

**Severity:** Info

**Why:** A reactive value that may be an object, or a closure that reads state, is passed to a
function that the compiler cannot follow.

**Impact:** The value on the screen stays live, because the compiled call runs again when its
arguments change. The compiler only cannot check what the function does with an object it
receives. The hint does not affect the build. Proven primitives do not report it.

**Fix:** Usually nothing. Pass the primitive values that the function needs, or read an intentional
snapshot with `untrack`, if the function may keep or change the object. When setup keeps the result
of a function that received a closure, `FICT-R006` reports it.

### FICT-R004: Reactive primitive in control flow

**Severity:** Error (default)

**Why:** A runtime reactive primitive (`createEffect`, `createMemo`, `createSelector`) is created inside non-JSX control flow without a scope boundary.

**Impact:** May cause memory leaks or unexpected lifecycle behavior.

**Fix:** Ensure reactive primitives are created at component top level or wrap them with explicit scope management (`createScope`/`runInScope`).

**Downgrade (non-production fallback only):** First opt out with `strictGuarantee: false`, then
set compiler `warningLevels` to override. Strict mode rejects `warn` and `off` overrides before
compilation because this diagnostic represents fallback lifecycle semantics.

```ts
strictGuarantee: false,
warningLevels: {
  'FICT-R004': 'warn',
}
```

### FICT-R005: Closure capture issue

**Severity:** Info for a closure that is passed to other code. Error (default) for a read that
cannot be tracked.

**Why:** The compiler checks where a closure reads state and which code subscribes to it.

An `$effect` or `$memo` callback, and the callbacks of `$async`, `createEffect`, `createMemo`,
`createAsyncMemo`, `prop`, `useDeferredValue` and `createSelector`, subscribe to what they read
while they run. It is an error when such a callback reads a state only later: after an `await`, or
in a function passed to `setTimeout`, `queueMicrotask` or `.then()`. A change of that state never runs
the callback again. The comparison function of `createSelector` does not subscribe either.

```js
$effect(() => {
  const timer = setTimeout(() => save(draft), 500) // FICT-R005: `draft` is not tracked
  return () => clearTimeout(timer)
})

$effect(() => {
  const value = draft // tracked
  const timer = setTimeout(() => save(value), 500)
  return () => clearTimeout(timer)
})
```

Reads that are meant to happen later are accepted: event listeners, `setInterval`, `onMount`, event
handlers, a state that the callback also reads before, a state that nothing can write, and reads
inside `untrack`.

It is also an error when an `$effect` reads state only after it found the element of a `ref`, and state
decides whether that element is rendered. A run without the element reads no state, so nothing runs the
effect again when the element appears:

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

The callback of `createEffect` runs during setup, before any element of the component exists. There the
error applies to every `ref` of the component.

In `const view = users.read(() => id)`, the fetcher receives the function as data.
Changing `id` does not start a new request. Strict builds report this when a reactive
consumer uses the result, for example in `<p>{view.data}</p>` or `if (view.loading)`.
Use `users.read(id)` or `users.read(reactive(() => id))` with `reactive` from
`fict/advanced`. If the fetcher expects a function and changes should not start a
request, write `const get = () => untrack(() => id)` and pass `users.read(get)`.

The hint names a closure that captures reactive values and goes to code the compiler cannot follow,
such as `subscribe(() => count)`. The closure reads the current value whenever that code runs it.

Callbacks of common synchronous iterator methods such as `map`, `filter` and `forEach` are not
mentioned. A fresh local array can hold a simple inline reader in a pattern such as
`const readers = []; readers.push(() => n * 2); const values = readers.map(f => f())`. An isolated
local object may supply its own receiver to a synchronous reader such as `box.read.call(box)`. An
inline synchronous getter passed to a same-module hook is not mentioned when the hook only calls it
from a function or object getter it returns, or from a top-level `$memo` or `$effect` callback; see
the hook rules in `compiler-spec.md`.

**Impact:** After an untracked read the effect or memo keeps working with an old value, or never starts
to work. The hint does not affect the build.

**Fix:** For the error, read the state into a local before the `await` or the callback, as above, or
wrap the later read in `untrack(() => draft)` if a change must not run the effect again. For a missing
element, read the state that renders it before the check, move the effect into the component that
renders the element, or replace `createEffect` with `$effect`. Read request
results that update the UI from a [`resource`](./api-reference.md#resource) or `$async` instead of
writing state after the Promise settles. For the hint, usually nothing. If setup keeps the result of
code that received a closure, `FICT-R006` reports it.

### FICT-R006: Reactive control-flow re-execution

**Severity:** Error (default)

**Why:** Setup runs once, so a value that setup computes from reactive state has to be computed
again when the state changes. The diagnostic reports code that the compiler cannot run again,
when a reactive consumer shows the result. Reactive consumers are JSX children and attributes
other than event handlers and `ref`, `$memo` and `$effect` callbacks, the value that a component
returns, and a value that a hook returns unchanged. A snapshot taken with `untrack` from Fict is
never reported.

**Branches, loops and `try`.** A top-level statement of a component or hook that does nothing except
assign locals runs again by itself:

```js
let label = 'Save'
if (busy) label = 'Saving' // live

let total = 0
for (const item of items) total += item.price // live
```

The locals must be declared with `let` in the same body before the statement, and no other
statement may assign them. The statement may not contain `return`, `await`, a hook call, a visible
effect or an uncaught `throw`. JSX, closures, `$memo` and `$effect` may read the locals afterwards,
but setup may not: `const text = label + '!'` and `return { label }` in a hook would read them once.
Other statements that depend on state are reported.

**Reactive returns.** `if (loading) return <Spinner />`, `switch` with returns and the equivalent `try`
form stay live. The condition can read state, props, a `$store`, what a hook returned, or a request
(`if (user.loading) return ...` for `const user = users.read(...)`), and the last `return` can choose
as well (`return error ? <Failure /> : <Page />`). A condition that combines state with a call the
compiler cannot follow (`if (count > 0 && maybe()) return ...`) and a guard that throws
(`if (props.fail) throw ...`) are reported. An accessor of a router `query` is such a call
(`if (user.loading()) return ...`); read it into a `const` first. Also reported are reactive statement
branches around value-only returns that have no supported form, and every reactive return when
`lazyConditional: false` disables the lowering. A component that returns a value instead of JSX is a
consumer too: a returned expression that mixes its value with hook calls, assignments, deletion or
suspension reports `FICT-R006`.

**Resource arguments.** A request such as `users.read(id + 1)` can evaluate its argument again
when `id` changes. A write such as `users.read(id++)` or a helper that changes external state
during that calculation would replay the write. Move the write outside the request. To pass the
initial value explicitly, use `users.read(untrack(() => id))`. A synchronous getter passed
to a known resource must also be free of side effects. In `users.read(reactive(() => id++))`,
changing the ID can trigger the same getter again. Update the ID in an event handler and
return `id` from the getter. The getter can still build and modify local data.

**Reassigned locals.** A `let` or `var` that is assigned outside such a statement is ordinary
storage. It is reported when an assignment reads reactive state (`p = Math.min(p, 100)`), or runs
only under a reactive condition (`active && (cls = 'on')`). The same is true for assignments in
callbacks (`rows.forEach(row => { total += row.price })`) and in local functions that setup calls,
for destructuring, and for a local whose reactive initial value setup replaces.

**Function keys in a request.** A projection such as `const data = users.read(() => 42).data`
creates a new function on every evaluation. When the request finishes, the next evaluation can
miss the cache and start another request. Keep the view in a local such as
`const view = users.read(() => 42)` and read `view.data`, or pass a stable function reference.
An optional call or fallback does not stabilize the key. For example,
`const { data } = users.read?.(() => 42) ?? {}` can repeat the request when the method exists.

**Containers that setup edits.** An array, object or collection is reported when an edit depends on
reactive state but the container is created only once (`const seen = new Set(); seen.add(id)`), when
setup changes a container that a derived value already read, and when a callback writes state into
the items it receives (`each(rows, row => { row.active = row.id === selected })`). Replacing the props
parameter of a component with a copy (`props = { size: 'md', ...props }`) is reported too. Edits that
the compiler can run together with the derivation are live; see
[Setup Writes](./reactivity-semantics.md#setup-writes).

**Statements that run again.** A setup statement that reads state, such as `track(count)`, runs again
after every change. It is reported when each run builds on the previous one, as with `hits++` in
`track`, or undoes what a later statement of setup stored.

**Code that the compiler does not follow.** A closure can read state inside code that the compiler
does not see. When setup keeps the result of such code, nothing computes it again:

```js
const label = format(() => count) // FICT-R006 when `label` is rendered
const label = $memo(() => format(() => count)) // live
```

This also applies to a helper such as `const load = key => users.read(key)`.
When the helper receives a closure, setup can keep the initial `undefined` from
`load(reactive(() => id)).data` even after the request finishes. Pass the value
to the helper with `load(id)` or mark the input at the resource call with
`users.read(reactive(() => id))`.

This covers functions that receive a closure over state, functions and getters taken from the result
of a hook (`const { total } = useCart(); const sum = total()`) or from a
[context value](./reactivity-semantics.md#context-values), local factories that cache what a
getter returned, methods and fields of classes declared in the component, and generators. A
callback that returns nothing does not affect the result, and the wrappers of `debounce` and
`throttle` run later, so those calls are accepted.

The compiler does follow functions of the same file. A result is reported when such a function keeps
what the closure answered (`const label = remember('label', () => count * 2)` with a module `Map`), or
when setup runs a closure that the function stored. A closure that the function only registers or
delays (`const stop = listen(() => save(count))`) is accepted. An initializer that is itself an assignment
(`const result = (total = count)`) and an expression that calls a hook and reads the returned accessor
or store in one step (`useCart().total + 1`, `usePosts().loading`, `useContextAccessor(Theme)().color`)
also keep the value of setup, except in JSX, which reads the result of the hook again.

**Impact:** Opt-out builds permit these shapes, but they do not guarantee that the result remains
reactive. A predicate may be evaluated only during component setup. For example,
`if (props.fail) throw new Error()` can ignore later changes to `props.fail`. Other fallback
shapes can execute broader code paths or remount branch output, so DOM identity is not
guaranteed either. Use opt-out only to investigate a boundary, not as a reactivity fix.

**Fix:**

- Compute the value as a derived `const`, for example with `reduce` or a conditional expression, or
  directly in JSX
- For code that the compiler does not follow, write `const value = $memo(() => ...)` or call the code
  in JSX
- For an intentional one-time value, use `untrack(() => ...)`
- For a container, build it from its reactive inputs in one derived `const`, and make later edits
  before anything reads it
- For component props, use `mergeProps(defaults, props)`
- For a hook result, declare it or one of its members first (`const { total } = useCart()`), and let a
  hook return a derived `const` or a getter such as `get label() { return label }`
- For a condition, keep calls that the compiler cannot follow out of it, or move the branch into JSX
  (`cond ? <A /> : <B />`). Keep `lazyConditional` enabled when branch returns must update after mount

**Strict mode:** Set compiler `strictReactivity: true` to treat `FICT-R006` as a build error by
default. You can still override it with `warningLevels`.
`strictGuarantee` is enabled by default for fail-closed behavior where non-guaranteed reactivity
diagnostics cannot be suppressed or downgraded. Production compilation (`NODE_ENV=production`)
force-enables it even when an integration passes `strictGuarantee: false`. Set
`strictGuarantee: false` only when intentionally opting out in non-production migration or
benchmark builds.
Set `FICT_STRICT_GUARANTEE=1` in CI to force-enable strict mode globally.
For the overall guarantee/fallback/unsupported map, see `docs/reactivity-guarantee-matrix.md`.

### FICT-R007: Reactive write in JSX child expression

**Severity:** Error (default)

**Why:** A JSX child expression writes to reactive state while the compiler is
trying to install the child as a DOM binding.

**Impact:** The write cannot be represented as a stable DOM binding without
mixing render reads and writes. In opt-out builds this is reported as a warning;
under `strictGuarantee` the build fails closed.

**Fix:** Move the write into an event handler, effect, or statement before the
JSX return:

```tsx
// Triggers FICT-R007
return <div>{count++}</div>

// Prefer an explicit statement boundary
count++
return <div>{count}</div>
```

### FICT-R-ALIAS-WRITE: Write to a read-only reactive alias

**Severity:** Error

**Why:** A local that a component, a hook or the module declares from state, including a
destructured or transitive alias, is a compiler-managed read view. Replacing or updating it would
not update the original state and can otherwise leave rendered output stale or defer the failure to
a runtime `TypeError`.

Locals of other functions are ordinary variables. In an event handler or helper, `let next = count`
copies the current value, and `next++` changes the copy. A local that was declared with another
value and later stores state (`let latest = 0` and then `latest = count` in an event handler) stays
an ordinary local as well.

**Impact:** Direct assignment, compound assignment, update, assignment-pattern, and captured
closure writes to the alias fail compilation. Projected mutations such as `alias[key]++` and method
calls that may change the receiver use [`FICT-M`](#fict-m-direct-mutation-of-nested-state), because
they mutate the current nested value rather than replace the signal.

**Fix:** Update the original state binding or assign the replacement to a new ordinary local:

```ts
let state = $state({ count: 0 })
const { count } = state

// Triggers FICT-R-ALIAS-WRITE
count++

// Replace the original shallow signal value instead
state = { ...state, count: state.count + 1 }
```

This diagnostic is always a hard error. `strictGuarantee: false`, `warningLevels`, and
`fict-ignore` cannot suppress it.

### FICT-R-DERIVED-WRITE: Write to a derived declaration

**Severity:** Error

**Why:** A value declared from state dependencies is emitted as a compiler-managed derived
accessor. Reassigning the declaration would replace the derived graph node instead of updating its
source state.

**Impact:** Direct, compound, update, and assignment-pattern writes to the derived binding fail
compilation. An explicitly mutable `let` initialized from a computed state value remains an
ordinary snapshot.

**Fix:** Update the source state, or compute the replacement under a new local name:

```ts
let count = $state(0)
const doubled = count * 2

// Triggers FICT-R-DERIVED-WRITE
doubled = 4

// Update the owner instead
count = 2
```

This diagnostic is always a hard error. `strictGuarantee: false`, `warningLevels`, and
`fict-ignore` cannot suppress it.

### FICT-R-CYCLE: Cyclic derived dependency

**Severity:** Error

**Why:** Two or more derived bindings depend on each other, or one derived binding references
itself. The resulting memo graph has no valid evaluation order.

**Impact:** Emitting the graph would create recursively evaluating accessors that can overflow the
stack or loop at runtime.

**Fix:** Break the cycle by deriving both values from an independent state source, or compute the
mutually dependent values together in one acyclic derivation. This diagnostic is always a hard
error: `strictGuarantee: false` and `warningLevels` cannot downgrade or suppress it.

---

## Performance (FICT-X\*)

### FICT-X003: Inline function in JSX

**Severity:** Warning

**Why:** A non-event inline function is passed as a JSX prop.

**Impact:** This advisory concerns non-event props whose receiving component may compare callback
identity (for example a render prop cache). It does not imply that a Fict component re-renders
or that every inline callback changes identity on a reactive update. Normal DOM event handlers, refs, and the official ErrorBoundary fallback
are excluded. Use `warningLevels` to adjust this advisory for your project.

**Fix:** If needed, extract to a named function:

```js
// Triggers FICT-X003
<MemoizedButton renderLabel={() => label} />

// Usually fine in Fict
<button onClick={() => count++} />

// Extract if a non-event prop needs stable identity
const renderLabel = () => label
<MemoizedButton renderLabel={renderLabel} />
```

---

### FICT-FUNCTION-ASYNC-COMPONENT: Async component under the synchronous render ABI

**Severity:** Error

Async components return promises, but the component invocation ABI requires a
synchronous Fict node. Move asynchronous work into an ordinary helper and keep
the component itself synchronous.

### FICT-FUNCTION-GENERATOR-COMPONENT / FICT-FUNCTION-GENERATOR-HOOK: Generator render owner

**Severity:** Error

Generator components and hooks return iterators instead of the synchronous node
or hook value required by the runtime ABI. Move iterator work into an ordinary
helper.

### FICT-FUNCTION-ASYNC-HOOK-AFTER-AWAIT: Render setup after suspension

**Severity:** Error

An async hook may read an accessor created before its first suspension, but it
must not create JSX, call another hook, or create reactive render state after an
`await`. Move all hook and JSX setup before the first suspension.

### FICT-COMPONENT-CLASS: Class binding used as a JSX component

**Severity:** Error

Fict components use a synchronous function invocation ABI. A local class,
class-expression binding, or statically known class-valued member cannot be used
as a JSX component because invoking it without `new` would fail at runtime.
Replace the class component with a function component; ordinary non-JSX class
helpers remain supported.

### FICT-TS-NAMESPACE-REFERENCE: Unsafe TypeScript namespace reference

**Severity:** Error

The TypeScript namespace compatibility pass could not preserve a namespace
member reference or write. This includes references from one merged declaration
segment to a non-exported binding owned by another segment and syntax positions
that cannot be synchronized through the namespace object safely. Export the
shared binding, or keep its declaration and all uses in the same namespace
segment.

### FICT-TS-DECORATOR-STANDARD: Standard decorators require lowering

**Severity:** Error

The pinned OXC transform preserves standard decorator syntax instead of
producing JavaScript that Fict's supported Node targets can execute. Lower the
decorators with a target-compatible transform, or remove them, before native
Fict compilation. Legacy TypeScript parameter decorators remain supported by
the explicit legacy lowering path.

### FICT-USING-UNSUPPORTED: Explicit resource management is not modeled

**Severity:** Error

`using` and `await using` declarations require disposal on every normal and
abrupt scope exit. Fict rejects them until those lifetime edges are represented
in HIR; otherwise reactive rewriting could silently omit or reorder disposal.
Use explicit `try`/`finally` cleanup outside compiler-owned reactive lowering.

### FICT-CJS-IMPORT-META-RESOLVE / Node ESM resolution in CommonJS output

CommonJS compilation reports an error for direct access to `import.meta.resolve`.
Node resolves `import` and `require` package conditions separately. Choose module
output to use the native ESM resolver. CommonJS file modules support
`import.meta.url`, `import.meta.filename`, and `import.meta.dirname`.

---

## Misc (Legacy / Generic)

These warnings are emitted by the compiler but are not part of the numbered FICT-\* catalog.

### FICT-M: Direct mutation of nested `$state`

**Severity:** Error (default). Info for a method that the compiler assumes to be read-only.

**Why:** Changing an object in place does not call the setter of the state that holds it, so no
consumer updates. The error covers assignments to properties, `delete`, and method calls that may
change their receiver, for:

- a `$state` object, any part of it, and aliases of it
- the state that a hook returned
- an argument of a local function that changes its parameter, as in
  `const add = (list, item) => { list.push(item) }; add(items, item)`
- a derived array, object or collection, and the result of a `$memo`, once setup is over. The next
  computation throws the change away.

Method calls are judged by the receiver and the name of the method:

- For a proven built-in receiver, the compiler knows the method. `Map#get`, `Set#has`, `Array#map`
  and `Date#getTime` are accepted, `Array#push` and `Map#set` are errors. Proofs are a
  `$state<T>` type argument or binding annotation with a built-in type, the initial value and all
  replacements of the state, and the type information that the Vite plugin provides. Concatenation
  keeps a string (`text += suffix`), and numeric arithmetic keeps a number (`count *= 2`). A
  replacement of a different or unproven family invalidates the proof. A type is owned by the
  caller and not checked at runtime.
- Methods of proven primitives cannot change anything and are accepted.
- For a receiver of unknown type, a name that only reads in every built-in type that has it, such as
  `map`, `trim`, `get` or `has`, is assumed to read. This is a hint, and the build succeeds.
- Any other name, such as `push`, `set` or `format`, stays an error. So does a method that the file
  replaces, as in `rows.map = custom`.

`$store` objects may be changed in place. See the
[collection receiver contract](./collection-receiver-contract.md) for tested examples.

**Impact:** The UI does not update. The diagnostic is an error under the default `strictGuarantee`
and a warning only in explicit fallback mode.

**Fix:** Use immutable updates or `$store`. For an unknown receiver, declare its type:
`$state<Item[]>([])`.

```js
// Wrong
state.user.name = 'Alice' // FICT-M
state.values.set('key', 1) // FICT-M
state.customMutator() // FICT-M, the compiler cannot tell what the method does

// Correct
state = { ...state, user: { ...state.user, name: 'Alice' } }
```

### FICT-H: Dynamic property access

**Severity:** Error (default) for a write. Info for a read or call.

**Why:** A write to a computed key of a shallow reactive object does not call its setter, and the
key does not name a static path that the compiler could report more precisely.

Reads are live. `<td>{record[field.source]}</td>` and `const cell = record[field.source]` track both the
current record and the selected key. The dependency is the whole object, so a change of another
property computes the expression again. A hint can say so; it does not affect the build. A call
such as `actions[name]()` on a `$state` object also reports `FICT-M`, because the compiler does not know
which method runs.

**Impact:** After a write, the UI does not update.

**Fix:** Replace the record, for example `form = { ...form, [key]: value }`, or use `$store` for
key-level mutation. Store proxies track the actual key at runtime, including nested objects and
immutable property aliases. Certified array indexing is also supported.

A container that a `$memo` or `$effect` callback, an event handler or another nested function creates
as an object or array literal and never rebinds, such as
`const acc = {}; for (const word of words) acc[word] = (acc[word] ?? 0) + 1`, is a plain local value
rebuilt on each run, so computed keys on it are not reported. A write to a computed key of a value
read out of it, such as `local.record[key] = value`, still is. Merely narrowing a key with a
conditional or TypeScript type does not establish a static property path.

### FICT-H002: Unsupported or inconsistent hook return accessor shape

**Severity:** Error under `strictGuarantee` (default); Warning in opt-out builds.

**Why:** A hook returns the same field (object key, array slot, or the direct
return value) with incompatible shapes across branches: a reactive accessor in
one branch and a plain value in another, or different reactive accessor kinds
such as a signal in one branch and a memo in another. The return shape is part
of the hook's ABI — same-file consumer rewriting and cross-package metadata both
require each slot to be consistently a plain value or consistently the same
reactive accessor kind. A mixed shape is ambiguous: the consumer cannot both
call `t.count()` and read `t.count`, and writable signal semantics are different
from read-only memo semantics.

The hook metadata contract supports a direct accessor or one flat object/tuple level.
An inline nested return such as `return { nested: { count } }` also reports H002 when
`count` remains an accessor. Expose it as a top-level member, or return an explicit
callback such as `return { nested: { read: () => count } }` and call it at the consumer.
An accessor behind a computed key (`return { [name]: count }`) is reported as well, because
callers cannot learn which member holds it.

H002 also reports results that setup computes once. A hook body runs once for each caller, so a
value computed in the `return` from reactive state, directly or through a function that setup runs
for it, never changes for the caller. The same is true for a `return` that a reactive condition
selects. Hooks that keep no state of their own and are only called in their own file run again when
their arguments change, so they are not reported, and neither is an explicit `count()` read of state
or of a derived value, or a value that depends only on state that nothing can write after setup.

Consumer destructuring must also preserve that contract. Flat object/tuple
patterns support renaming and tuple holes. Defaults, rest, computed keys and
nested targets report H002; keep the result object and use explicit members
instead. Opt-out builds retain those unsupported authored patterns with a warning.

A result that contains accessors only works where the compiler can see that it is the result of
the hook. Read members by name, take them out with a pattern, give the result another name
(`const same = cart`), or return it from another hook. H002 reports every place that passes on the
whole object, because the receiver would get accessor functions instead of values: an argument of a
function or hook, a component prop, a JSX spread, an element of an array or object, a result that a
condition selects, a reassigned `let`, and a loop over the result.

The compiler can resolve `cart[key]` when `key` is a `const` holding a string or numeric literal.
With a runtime key, only direct DOM children and fragments unwrap the selected accessor. Using
such a key for an attribute or a component's children reports H002. Select a member by name
instead, for example `<input value={cart.total} />`. Results that hold only functions, stores
or plain values can be passed on.

```tsx
const cart = useCart() // { total, items, add }

<Summary cart={cart} /> // FICT-H002: `cart.total` is a function inside Summary
<Summary total={cart.total} onAdd={cart.add} /> // live
```

```ts
function useThing(flag) {
  let count = $state(0)
  if (flag) return { count } // accessor
  return { count: 'off' } // plain value — FICT-H002
}
```

**Impact:** Under `strictGuarantee` the build fails closed. In opt-out builds
the conflicting slot is not published as an accessor and a warning is emitted.
A receiver of a whole result renders the text of a function or computes `NaN`.

**Fix:** Return a consistent shape from every branch:

```ts
// Always a plain value:
return flag ? { count: count() } : { count: 'off' }

// Always the same accessor kind:
return flag ? { count } : { count: () => 'off' }
```

Assign a computed or selected value to a `const` and return the `const`:

```ts
function useCart() {
  let items = $state<Item[]>([])
  const label = items.length > 9 ? '9+' : String(items.length)
  return { label } // live; `return { label: String(items.length) }` reports FICT-H002
}
```

Pass the members that a receiver needs. If it needs all of them, keep the data in a `$store` and
return the store, which can be passed on as a whole.

### FICT-H003: Imported hook metadata unavailable

**Severity:** Error under `strictGuarantee` (default); Warning in opt-out builds.

**Why:** A hook-like import is used, or a module is re-exported, before the compiler integration can
prove its current reactive shape. This includes unresolved aliases, packages without published
Fict metadata, and module cycles that cannot produce complete metadata. Calling the result as an
accessor without that proof could turn a plain value into a runtime `TypeError`; treating an
accessor as plain could instead produce invalid arithmetic or stale UI.

**Impact:** Strict builds stop rather than emit code with guessed hook semantics. Opt-out builds
retain the opaque value behavior and emit a warning.

**Fix:** Make the metadata source authoritative and current: publish package metadata, use the Vite
or Webpack graph integration, or break the metadata cycle. A custom direct host must resolve
`scan` results into `ResolvedMetadataInput[]` and pass them through `CompileRequest.metadata`;
Vite-only virtual module integrations may use the plugin's integration-level
`resolveModuleMetadata` hook. A hook that intentionally returns only plain values may publish
empty current metadata to prove that shape.

**Verification:** Native missing/opaque metadata and cycle behavior is covered by
`crates/fict-compiler/src/pipeline.rs`, `packages/vite-plugin/src/__tests__/native-backend.test.ts`,
and `packages/webpack-plugin/src/__tests__/resolver-boundary.test.ts`.

### FICT-HIR-MACRO-OPTIONAL: Optional compiler macro call

**Severity:** Error

**Why:** A compile-time macro such as `$state`, `$effect`, `$memo`, or `$async` is called through optional
chaining. Runtime creators such as `createMemo?.(...)` are ordinary JavaScript and are not covered
by this diagnostic.

**Impact:** The compiler cannot give an optional macro call stable slot semantics.

**Fix:** Call compiler macros directly after handling optionality outside the macro call.

Other `FICT-HIR-*` and `FICT-OXC-EMIT-*` diagnostics are internal verifier/emitter failures rather
than a generic unsupported-syntax bucket. Preserve their exact code and report the smallest source
fixture; do not rewrite supported JavaScript merely to avoid an internal code.

### FICT-HIR-MACRO-UNBOUND: Compiler macro is not imported

**Severity:** Error

**Why:** An unresolved call uses the reserved `$state`, `$effect`, `$memo`, or `$async` spelling without a
matching named import from a Fict entrypoint.

**Impact:** The call would otherwise remain in emitted JavaScript and fail at runtime instead of
receiving compiler semantics.

**Fix:** Import the macro by name from `fict`. A locally declared function with the same name, or a
binding imported from another package, remains an ordinary JavaScript call.

### FICT-HIR-MACRO-NAMESPACE: Compiler macro accessed through a namespace

**Severity:** Error

**Why:** A Fict namespace import accesses `$state` or `$effect` through a static or statically known
computed property, such as `Fict.$state()` or `Fict['$state']()`.

**Impact:** Namespace access cannot carry the direct imported binding identity required for macro
lowering.

**Fix:** Replace the namespace access with a named import and direct call. Namespace `$memo` is a
supported runtime accessor creator and does not produce this diagnostic.

### FICT-HIR-MACRO-VALUE: Compiler macro used as a runtime value

**Severity:** Error

**Why:** A named compiler macro import is referenced without being called directly.

**Impact:** Compiler macros have no runtime value contract and cannot be stored, passed, or
returned.

**Fix:** Call the imported macro directly at the use site.

### FICT-NATIVE-LOAD: Native compiler could not be loaded

**Severity:** Error

**Why:** Editor tooling could not load the platform-specific native compiler package.

**Impact:** The editor falls back to static analysis and cannot provide native compiler traces.

**Fix:** Reinstall dependencies for the current platform and verify the matching
`@fictjs/compiler-*` package is present.

### FICT-NATIVE-HOST: Native compiler host failure

**Severity:** Error

**Why:** Editor tooling caught an unexpected exception while invoking the native compiler host.

**Impact:** The editor falls back to static analysis for that request.

**Fix:** Follow the underlying message and report the fixture if the failure is reproducible. Normal
compile failures are returned as their exact structured diagnostic codes and do not use a generic
tooling alias.

---

## Notes

- Compiler emits additional internal codes during transformation that are not exposed as lint rules.
- Keep lint and compiler versions in sync to ensure consistent warning surface in editor and build logs.
- Diagnostics can be suppressed with `fict-ignore` / `fict-ignore-next-line` when strict guarantee mode is disabled.
- `strictGuarantee` blocks suppression for covered guarantee diagnostics.
- Diagnostics with the severity Info are hints. They name something that the compiler assumes but cannot
  check. Neither `strictGuarantee` nor `warningsAsErrors: true` turns them into errors, and the Vite and
  Webpack plugins do not print them. To enforce one, name its code: `warningsAsErrors: ['FICT-S002']` or
  `warningLevels: { 'FICT-S002': 'error' }`.

## See Also

- [reactivity-semantics.md](./reactivity-semantics.md) — Reactive behavior rules
- [compiler-spec.md](./compiler-spec.md) — Compiler transformation details

### FICT-ASYNC-PRODUCER: Unsupported async producer

**Severity:** Error

**Why:** The `$async` callback is unknown, async or a generator.

**Impact:** Compilation stops before emitting an unsupported async or lifetime contract.

**Fix:** Capture inputs synchronously and return a Promise or AsyncIterable from an ordinary helper. Native continuations do not inherit reactive tracking.

### FICT-ASYNC-ARGUMENTS: Invalid async macro arguments

**Severity:** Error

**Why:** `$async` was not given exactly one producer callback.

**Impact:** Compilation stops before emitting an unsupported async or lifetime contract.

**Fix:** Pass one synchronous producer. Use `createAsyncMemo` from `fict/advanced` for manual runtime options.

### FICT-ASYNC-READONLY: Write to an async result

**Severity:** Error

**Why:** An async value or accessor is being assigned, updated, deleted or mutated.

**Impact:** Compilation stops before emitting an unsupported async or lifetime contract.

**Fix:** Change producer inputs, call the manual accessor refresh method, or make an explicit immutable copy. The async node is not a signal setter.

### FICT-PLACEMENT-ASYNC-TARGET: Async declaration needs a direct binding

**Severity:** Error

**Why:** `$async` is not assigned directly to a single identifier.

**Impact:** Compilation stops before emitting an unsupported async or lifetime contract.

**Fix:** Use `const value = $async(producer)`, then read that value in a reactive consumer.

### FICT-PLACEMENT-ASYNC-CONST: Async declaration needs const

**Severity:** Error

**Why:** The declaration uses a mutable binding for a read-only async result.

**Impact:** Compilation stops before emitting an unsupported async or lifetime contract.

**Fix:** Use `const`, and update producer inputs to refresh the result.

### FICT-PLACEMENT-ASYNC-OWNER: Async declaration outside a supported owner

**Severity:** Error

**Why:** The macro appears in an ordinary nested function rather than component, hook or module setup.

**Impact:** Compilation stops before emitting an unsupported async or lifetime contract.

**Fix:** Extract a hook or create a manually disposed async memo inside an explicit runtime scope.

### FICT-PLACEMENT-ASYNC-CONTROL: Conditional async node creation

**Severity:** Error

**Why:** The macro appears in a loop, conditional or nested block.

**Impact:** Compilation stops before emitting an unsupported async or lifetime contract.

**Fix:** Move creation to the reactive owner top level. Let producer inputs and reactive consumers control when work is required.

### FICT-PREVIEW-ASYNC: Async graph cannot use Preview serialization

**Severity:** Error

**Why:** Preview resumability cannot serialize graph readiness, cancellation or generation ownership.

**Impact:** Compilation stops before emitting an unsupported async or lifetime contract.

**Fix:** Disable Preview resumability and use eager Core event handlers. This boundary does not disable the async graph in ordinary compiled output.

### FICT-ASYNC-NESTED: Async dependency construction inside a producer

**Severity:** Error

**Why:** An async generation constructs a new async memo or Resource. A pending
read would retry the producer and construct another pending dependency.

**Impact:** Compilation rejects a lifetime that could repeatedly discard its own
pending work. Synchronous nested computations remain generation-owned.

**Fix:** Create the async dependency outside the producer and read it inside, or
compose Promises/AsyncIterables into one producer result.
