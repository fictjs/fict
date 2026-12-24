# Strict Guarantee Cookbook

`strictGuarantee` is enabled by default. It turns diagnostics about values that
stop following state into build errors, so production code cannot silently show
an old value.

Code that stays live builds, even if the compiler cannot check all of it. It then
adds a hint, a diagnostic with the severity `info`. Hints never fail a build. The
Vite and Webpack plugins do not print them, and editors and `CompileResult.diagnostics`
show them.

Use this cookbook when a migrated component compiles in relaxed mode but fails
under the default profile.

## Recommended Workflow

1. Run the migration branch once with `strictGuarantee: false` outside
   production to inventory diagnostics.
2. Fix the source patterns instead of suppressing the diagnostics.
3. Re-enable `strictGuarantee: true`.
4. Add `FICT_STRICT_GUARANTEE=1` to CI so build steps cannot drift.

Do not ship `strictGuarantee: false`. Production compilation force-enables
strict guarantee even when an integration requests opt-out.

## Common Fixes

### Selector Sources And Callback Lifetimes

An official `createSelector` source runs synchronously in a computation owned by
the current root. It is a supported reactive callback, including named imports,
renamed imports, namespace members, and intact local aliases:

<!-- strict-example: selector-source -->

```tsx
import { $state, createSelector } from 'fict'

export function SelectionExample() {
  let selected = $state(1)
  const isSelected = createSelector(() => selected)
  return (
    <button class={isSelected(1) ? 'selected' : ''} onClick={() => (selected = 2)}>
      Select second
    </button>
  )
}
```

<!-- /strict-example -->

The equality callback must not capture additional reactive inputs. It runs when
the source changes or a key is read, so those captures would not have an independent
subscription. Include all changing inputs in the source and compare its arguments.
`FICT-R005` reports a comparison that reads other state.

### Reads After `await` And In Timers

An `$effect` or `$memo` subscribes to what it reads while it runs. A state that it
reads only later does not run it again, so strict builds report `FICT-R005`:

```tsx
// Before
$effect(() => {
  const timer = setTimeout(() => save(draft), 500)
  return () => clearTimeout(timer)
})

// After: the effect depends on `draft`.
$effect(() => {
  const value = draft
  const timer = setTimeout(() => save(value), 500)
  return () => clearTimeout(timer)
})
```

The same rule applies to code after an `await` and to `.then()` callbacks. If a change
must not restart the work, read the state with `untrack(() => draft)`. Listeners,
intervals, `onMount` and event handlers read the current value each time and need no
change.

### Effects On Optional Elements

`$effect` starts when refs are set. If state decides whether the element is rendered,
a run that finds no element must still read that state. Strict builds report
`FICT-R005` for the first form:

```tsx
// Before
$effect(() => {
  if (!panel.current) return
  panel.current.scrollTop = offset
})

// After: opening the panel runs the effect.
$effect(() => {
  if (!open || !panel.current) return
  panel.current.scrollTop = offset
})

return <div>{open && <div ref={panel} />}</div>
```

An effect inside the component that renders the element needs no such check.

### Resource Getters And Transition Handles

`resource.read` distinguishes ordinary function data from reactive argument
getters. A compiled call such as `users.read(id)` or `posts.read({ resource: props.name })`
tracks changes to that input. Expressions such as `users.read(id + 1)` and
`search.read(toQuery(filters))` work the same way. Keep the calculation free of side
effects. For example, `users.read(id++)` would update its own input and reports
`FICT-R006`. Use `users.read(untrack(() => id))` to keep the initial ID.

Create the resource view once in its owning component. An explicit getter can also
track state read inside a function from another module.

<!-- strict-example: resource-getter -->

```tsx
import { $state, useTransition } from 'fict'
import { reactive } from 'fict/advanced'
import { resource } from 'fict/plus'

const users = resource(async (_context, id: number) => ({ name: `User ${id}` }))

export function ResourceExample() {
  let id = $state(1)
  const [pending, start] = useTransition()
  const user = users.read(reactive(() => id))
  return (
    <section>
      <button onClick={() => start(() => id++)}>Next user</button>
      <p>{pending() ? 'Updating' : 'Ready'}</p>
      <p>{user.loading ? 'Loading' : user.data?.name}</p>
    </section>
  )
}
```

<!-- /strict-example -->

An immutable export of a resource carries its factory contract through named imports
and re-exports. A resource supplied by a prop, a context, an object or another
function can also follow an input. For example, `const user = props.users.read(reactive(() => id))`
keeps `user.data` and early returns on `user.loading` up to date. The getter
subscribes the resource. A surrounding effect must read its own dependencies.

Local method aliases and uncompiled JavaScript can use the same `reactive(() => id)`
form. Passing a plain function delivers that function to the fetcher. If the compiler
cannot verify the owner of `read`, it can still report `FICT-R002` and `FICT-R005`
hints. Check that the method belongs to a resource before handing it a closure
that captures component state.

The compiler preserves the `pending` accessor and stable `start` method as distinct
runtime bindings. Direct pending reads and derived labels update in both DOM
backends, while extracting an intact method does not allocate an implicit memo.

The transition callback executes synchronously in its owner's transition context;
registered downstream async work determines readiness. An `async` callback with
live captures after `await` is still outside this synchronous callback contract.

### Rest Props

Forwarding the remaining props to a native element works as in React and stays live:

<!-- strict-example: native-rest -->

```tsx
import { $state } from 'fict'

function Field({ label, ...rest }) {
  return (
    <label>
      {label}
      <input {...rest} />
    </label>
  )
}

export function RestExample() {
  let name = $state('Ada')
  return <Field label="Name" value={name} onInput={event => (name = event.target.value)} />
}
```

<!-- /strict-example -->

`FICT-J003` is a hint: one change updates every attribute of the spread, and unknown
props can reach the element. Name the props when that matters.

### Dynamic Keys

Reading a dynamic key is live. The expression depends on the whole object:

```tsx
const value = settings[userInput]
```

Writing one does not call the setter of the state, so `FICT-H` rejects it:

```tsx
// Before
form[field] = event.target.value

// After: replace the object.
form = { ...form, [field]: event.target.value }
```

For large maps that change often, use `$store`. It tracks each key and may be changed
in place.

```tsx
const settings = $store({ compact: false, theme: 'light' })
settings[userSelectedKey] = nextValue
```

### Black-Box Function Escapes

A function of another module may receive any reactive value. The compiler passes the
current value and runs the call again when the state changes, so the result stays live:

<!-- strict-example: live-helper -->

```tsx
import { $state } from 'fict'
import { externalFormat } from 'external'

export function LiveExample() {
  let count = $state(1)
  return <button onClick={() => count++}>{externalFormat(count)}</button>
}
```

<!-- /strict-example -->

When the value may be an object, `FICT-S002` or `FICT-R002` adds a hint, because the function
could keep the object or change it in place. Pass the primitive fields it needs, such as
`externalFormat(String(user.name))`, if that matters.

A closure is different. It hides the state from the compiler, so a value that setup keeps would
never be computed again. `FICT-R006` reports it when the UI shows the value:

<!-- strict-example: closure-helper -->

```tsx
import { $memo, $state } from 'fict'
import { externalFormat } from 'external'

export function ClosureExample() {
  let count = $state(1)
  // `const label = externalFormat(() => count)` would keep the first result.
  const label = $memo(() => externalFormat(() => count))
  return <button onClick={() => count++}>{label()}</button>
}
```

<!-- /strict-example -->

For an intentional one-time value, put the call inside the synchronous callback
of Fict's `untrack`:

<!-- strict-example: primitive-snapshot -->

```tsx
import { $state, untrack } from 'fict'
import { externalFormat } from 'external'

export function SnapshotExample() {
  let count = $state(1)
  const result = untrack(() => externalFormat(count))
  return <button onClick={() => count++}>{result}</button>
}
```

<!-- /strict-example -->

The formatter runs once and receives the initial number. Clicking the button
changes `count`, while `result` keeps its snapshot value. You can also capture
`const captured = untrack(() => count)` and pass that primitive to a helper later.

`untrack` does not clone objects and does not make nested mutations reactive. An async callback
is not a synchronous snapshot scope: reads after its first `await` are ordinary later reads.

### Hook Inputs And Results

A hook runs once. A hook with state of its own that receives `count` would keep the first
value, so `FICT-S002` rejects `useDouble(count)`. Pass a getter, and read it in a function, a
getter, `$memo` or `$effect` of the hook:

<!-- strict-example: hook-getter -->

```tsx
import { $memo, $state } from 'fict'

function useDouble(read) {
  const double = $memo(() => read() * 2)
  return { double }
}

export function HookExample() {
  let count = $state(1)
  const { double } = useDouble(() => count)
  return <button onClick={() => count++}>{double()}</button>
}
```

<!-- /strict-example -->

The result of a hook holds accessors, and only the compiler knows which members to call.
`FICT-H002` therefore rejects code that hands on the whole object. Pass the members:

```tsx
// Before: `cart.total` is a function inside Summary.
const cart = useCart()
return <Summary cart={cart} />

// After
return <Summary total={cart.total} onClear={cart.clear} />
```

If a receiver needs everything, keep the data in a `$store` and return the store.

A function that a hook returns, such as `total: () => sum(items)`, reads the current value each
time it runs. Call it in JSX or in `$memo(() => total())`; `const sum = total()` in setup keeps the
first result.

### Nested State Mutation

`$state` is shallow. Mutating a nested object can hide the write from the
dependency graph.

```tsx
// Before
let user = $state({ profile: { name: 'Ada' } })
user.profile.name = 'Grace'

// After: immutable update with $state.
user = { ...user, profile: { ...user.profile, name: 'Grace' } }
```

Use `$store` when direct deep mutation is the intended model.

```tsx
const user = $store({ profile: { name: 'Ada' } })
user.profile.name = 'Grace'
```

### Inline Components And Hooks

Component or hook definitions inside a component body can allocate reactive
state on every branch pass or obscure ownership.

```tsx
// Before
function Page() {
  function Row(props) {
    return <li>{props.item.title}</li>
  }
  return (
    <ul>
      {items.map(item => (
        <Row key={item.id} item={item} />
      ))}
    </ul>
  )
}

// After
function Row(props) {
  return <li>{props.item.title}</li>
}

function Page() {
  return (
    <ul>
      {items.map(item => (
        <Row key={item.id} item={item} />
      ))}
    </ul>
  )
}
```

### Branch Fallback And DOM Identity

Fict keeps supported `if-return`, `switch-return`, and JSX-only reads
fine-grained. When the compiler cannot prove fine-grained branch lowering, it
uses a tracked branch fallback that can remount the active branch.

If DOM identity matters, move long-lived DOM nodes outside the branch or split
the branch into keyed child components with tests that assert preservation.

## Suppression Rules

- `fict-ignore` and warning-level downgrades are not accepted for strict
  guarantee diagnostics.
- When a one-time value is what you want, say so with `untrack(() => ...)`. When the
  compiler cannot follow code that should stay live, wrap it in `$memo(() => ...)`. Both
  work for a single expression, so no build needs to opt out.
- Use suppressions only in non-strict test fixtures that intentionally exercise
  fallback behavior.
- Add an inline comment near every `strictGuarantee: false` test config that
  explains why the suite is behavior-first rather than guarantee-first.
