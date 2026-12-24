# Fict Compiler Spec (v1.0)

> This is the official specification for the Fict compiler v1.0. Use it as a reference when implementing transforms or understanding compiler behavior.

Goal:
Given a piece of TSX source code, the Fict compiler needs to:

1. **Find** all `$state` declarations (signal sources) according to strict validity rules.
2. **Infer** all derived expressions dependent on `$state`.
3. **Identify** dependencies in `$effect` and JSX dynamic bindings.
4. **Build** a minimized, glitch-free dependency graph.
5. **Generate** corresponding runtime calls (state/memo/effect/binding).
6. **Conservatively downgrade** and issue compilation warnings where semantics are uncertain.
7. **Ensure error isolation**: generated event/effect/child bindings run inside an error boundary if present; otherwise errors are allowed to surface.

This specification uses a set of "Rules A–L" to describe the entire process.

---

## Warning surface (new)

- `FICT-C003` Nested component definition – defining components inside another component causes identity/perf issues. Keep component functions at module scope.
- `FICT-M003` Memo contains side effects – `$memo` callbacks must be pure; writes to outer values, logging, timers, requests and document writes inside memo bodies are errors.
- `FICT-S002` State escape – a `$state` value that is not proven primitive goes to a function, which may retain or mutate the object. This is a hint, because the call runs again when the state changes. It is an error for stateful hooks and portal targets, which read their input once.
- `FICT-J002` Missing key in list – mapping without `key` now warns.

## 0. Terminology

- **Source**: Reactive source (signal) produced by `$state` declaration.
- **Derived**: Expression dependent on Source (directly or indirectly).
- **Effect**: Side-effect node declared by `$effect`.
- **Binding**: Dynamic attribute / children update function in JSX.
- **Region**: A group of Derived expressions closely related in terms of control flow/scope.
- **IR (Intermediate Representation)**: Abstract structure used internally by the compiler, not directly exposed to user code.
- **Error Boundary**: Runtime component that captures errors in render/effect/event/cleanup for its subtree and renders a fallback.
- **Hook**: Any function whose name matches **`^use[A-Z0-9_]`**, such as `useCounter`, `use2FA`, or `use_counter`. The compiler treats such functions as hooks when they are defined or invoked: their slot ordering is preserved, and object/array/direct returns are analyzed so that members like `{ count } = useCounter()` remain reactive accessors. Lowercase continuations such as `useful` are plain functions, so reactive returns are not inferred.
- **Reactive getter marker**: Runtime `isReactive` recognizes signal/computed accessors, prop getters, compiler-marked getters, and manual `reactive(fn)` getters. Plain zero-argument functions remain function values/callbacks.

---

## 1. Rule A: Identify `$state` Sources

### Syntax Form

```ts
let x = $state(42)
const y = $state({ foo: 1 })
```

Constraints:

- `$state` must be imported from `'fict'` (or subsequent official packages).
- Calls must appear at the **immediate top level of a component or hook (`useX`) function body**, before any possible early return. Module scope is **illegal**.
- `$state`, `$effect`, `$memo`, and custom hook calls after an early return are conditional creation and fail compilation, including in opt-out builds. Move these calls before the guard, or extract the guarded branch into a separate component. Returns inside nested callbacks do not count as returns from the containing component.
- `$state` **cannot** be called inside loops (`for`, `while`, `do-while`) or conditional branches (`if`, `switch`, ternary). This is a **hard compilation error**.
  - Rationale: Signals must be topologically stable; dynamic creation of signals inside control flow breaks the static graph and is often a bug (e.g., recreating state on every render if it were allowed).

### Compilation Behavior

1. Assign a unique ID (e.g., `s1`, `s2`) to each `$state` call.

2. Create `SourceNode` in IR:

   ```ts
   interface SourceNode {
     id: string // "s1"
     name: string // Source variable name: x
     type: 'state'
     initial: ASTNode
     scope: ScopeId
   }
   ```

3. Record all **read/write positions** for that variable:
   - Read: Appears as part of an expression (`x + 1`, `foo(x)`, etc.)
   - Write: Assignment / Increment / Decrement / Compound Assignment (`x = ...`, `x++`, `x += 1`, etc.)

4. Generate runtime initialization code (conceptually):

   ```ts
   const $__s1 = createState(42)
   // All reads/writes of x are rewritten as $__s1.get() / $__s1.set(...)
   ```

   Actual implementation will combine SSA/control flow for smarter rewriting, rather than simple replacement.

---

## 2. Rule B: Collect Derived Expressions

### What is Derived?

Any expression `E` that satisfies:

- Directly or indirectly reads a `$state` variable (`SourceNode`);
- And `E` is not at the outermost layer of an `$effect` call (effects are counted separately);

For example:

```ts
const subtotal = price * quantity
const label = `${user.firstName} ${user.lastName}`
const canSubmit = formValid && !submitting
```

The compiler needs to:

1. Assign `DerivedNode` for each such expression:

   ```ts
   interface DerivedNode {
     id: string // "d1"
     ast: ASTNode // AST of the corresponding expression
     scope: ScopeId
     sources: SourceNode[] // Direct dependencies
     derivedDeps: DerivedNode[] // Indirect dependencies
     usages: UsageSite[] // JSX / effect / event / etc.
   }
   ```

2. Fill `sources` and `derivedDeps` through one or more graph traversals.

---

## 3. Rule C: Memoization + control-flow branch reactivity

Each `DerivedNode` will be used several times in the source code. Usage types include:

- `ControlFlowUsage`: **Read at runtime** in control flow statements (`if`, `for`, `while`, `switch`, ternary in statements)
- `JSXBinding`: Read in JSX attributes/children
- `EffectUsage`: Read in `$effect` function body
- `EventUsage`: Read in JSX event handlers (e.g., `onClick` closure)
- `PlainUsage`: Read in other plain functions / plain closures

**Important distinction**: Defining a derived value (`const doubled = count * 2`) does NOT count as reading—it creates a memo by default (unless `"use no memo"` is active). The usage types above refer to where the derived value is **read at runtime**.

### Decision Logic

For each `DerivedNode` (default behavior):

1. **Always memoize** derived values (`MemoNode`), regardless of usage (JSX/effect/event/plain).
2. If `ControlFlowUsage` exists (derived is **read at runtime** in control flow):
   → The compiler emits reactive control-flow bindings (instead of re-running the whole component).

**Opt-out: `"use no memo"` directive**

- When `"use no memo"` is present (file-level or function-level), automatic memoization is disabled.
- Derived values are lowered as plain getters/expressions, and you can opt in with `$memo` / `createMemo`.

**Special: Event/Plain usage**

- Event handlers and plain functions read the **current memo value**.

**Optimization note**

- With optimization enabled, the compiler may inline an implicit derived memo when it has one later accessor read in the same straight-line statement list and its expression is safe to move.
- A single intrinsic JSX text consumer also permits inlining of total scalar expressions over closed, already initialized component state. This proof follows all writes and only accepts number/boolean/nullish state values. Result strings such as `` `Count: ${count}` `` are eligible; mutable string inputs, arbitrary calls, objects, BigInt/Symbol coercions, captured owners and component prop consumers keep their materialization boundary. Generated namespace copies represent one authored consumer only when both binding identity and name agree.
- An implicit memo with no authored or generated consumers is removed under the same total scalar proof. This removes its declaration and unused helper import; explicit memos and unproved inputs remain materialized.
- `inlineDerivedMemos: false` keeps user-named implicit memos. Compiler-generated `__*` temporaries remain eligible outside hooks.
- Hook return accessors and explicit `$memo` / `createMemo` calls are never removed by this pass.

**Special: Control Flow Branch Reactivity**

When a signal or derived memo is **read at runtime** in control flow:

```ts
let count = $state(0)
const doubled = count * 2  // just defines a memo, not a runtime read

if (doubled) {
  // ControlFlowUsage: `doubled` is READ at runtime here
}

return <>{count}</>
```

The compiler lowers this shape to reactive branch bindings when supported (e.g. sequential
`if-return` / `switch-return` and equivalent `try` branch returns), so branch output updates
without re-running the full component body.

When branch reads force the `trackBranchReads` fallback path, updates are semantic-first:
the active branch output is fully remounted rather than partially patched. This preserves
event handlers, refs, style/class object handling, prop removal, and branch-local cleanup,
but it does not preserve DOM node identity within that fallback branch.

**Contrast with JSX-only usage**:

```ts
let count = $state(0)
const doubled = count * 2  // just defines a memo

return <>{count}</>  // only JSX reads, no control flow read
```

Here `doubled` is defined but never read. Only `count` is read in JSX, so updates stay fine-grained.

### Example 1: Bind only to JSX

```ts
const total = price * quantity
return <div>{total}</div>
```

- `total` only has `JSXBinding` usage → memo.

### Example 2: Use only in events

```ts
const doubled = count * 2
const click = () => console.log(doubled)
```

- `doubled` is still memoized by default; events read the current memo value.

### Example 3: Use in both

```ts
const doubled = count * 2

return (
  <>
    <div>{doubled}</div>
    <button onClick={() => console.log(doubled)} />
  </>
)
```

- → memo + event reads current memo value.

---

## 4. Rule D: Control Flow Region Grouping

### Problem

The following code:

```ts
const count = videos.length
let heading = emptyHeading
let extra = 42

if (count > 0) {
  const noun = count > 1 ? 'Videos' : 'Video'
  heading = `${count} ${noun}`
  extra = computeExtra()
}
```

If we build memos for `heading` and `extra` separately, it leads to:

- Duplicate calculation of `count`
- Duplicate evaluation of if conditions
- Logic fragmentation

### Strategy: Build **Region**

1. Find the AST subtree containing all Derived expressions, assignments, and supporting control flow (`if` / `switch` / `for`).

2. Through static analysis, aggregate them into a **Minimal Enclosed Region** `Region`:
   - Variables before entering Region (e.g., `videos`, `emptyHeading`) as input;
   - Region internally freely uses local variables, control flow;
   - Region outputs several derived results (e.g., `heading`, `extra`).

3. Create a `MemoNode` for the entire Region, returning an object or tuple:
   - `{ heading, extra }` or `[heading, extra]`

### Compilation Illustration

```ts
const $viewState = createMemo(() => {
  const count = videos.length
  let heading = emptyHeading
  let extra = 42

  if (count > 0) {
    const noun = count > 1 ? 'Videos' : 'Video'
    heading = `${count} ${noun}`
    extra = computeExtra()
  }

  return { heading, extra }
})

insert(headingNode, () => $viewState().heading)
insert(extraNode, () => $viewState().extra)
```

This way:

- Logic stays together (readable)
- Only one memo (maintainable)
- Reasonable performance (avoids duplicate calculation)

Not every block qualifies: it may do nothing except assign locals. Section 15.2 lists the conditions
under "Control Flow Regions". Setup runs once, so a statement that reads an output immediately, such
as `return { heading }` in a hook, would create a one-time snapshot and reports `FICT-R006`. Return a
getter or closure instead. A block that depends on state and does not qualify reports `FICT-R006` as
well; use expression-only JSX or a supported branch return for it.

---

### Component root values

Component setup executes once. Non-JSX root expressions such as `return props.children`,
`return 'n=' + props.n`, and `return items.map(item => <li>{item}</li>)` execute in an owned
reactive child binding, in both DOM backends. Expression-bodied arrows have the same contract.
The binding also preserves the SSR range during strict hydration, including named render
callbacks that create template nodes while computing their result.

A same-module function used as a JSX tag (including an immutable local alias) has the component
role even when its body contains no JSX. Ordinary uppercase utility functions retain JavaScript
call semantics. A separately compiled value-only wrapper can make its component role explicit
with a JSX fragment, for example `return <>{props.children}</>`.

Directly returning a stateful hook or runtime factory result preserves one setup invocation.
A larger root expression containing setup calls, assignments, deletion, or suspension cannot be
moved into a reactive consumer: it reports `FICT-R006`; an opt-out build retains the snapshot.
Move that work into setup statements and return a value-only expression. Reactive statement
branches around non-JSX returns also require a supported branch-return lowering; otherwise they
report `FICT-R006`. Explicit `untrack` snapshots and unmarked callback values keep their existing
semantics.

### VNode instance identity

The VNode backend and foreign-namespace fallbacks reconcile reactive child ranges.
Keyed rows retain their component state and DOM nodes through immutable item updates,
reordering and filtering. Matching requires the same key, component/element type and
JSX source site. A type or key change replaces the instance; switching between distinct
JSX branches also replaces it. Repeated truthy updates to the same conditional branch
preserve its instance. Numeric and string keys remain distinct; duplicate keys match
by occurrence within a type/site.

Retained components receive current props without rerunning setup. Removed instances
clean up once, including nested and multiple-root content. New mounts run after their
complete range is inserted. SSR emits balanced VNode ranges so strict hydration can
retain the server nodes and apply the same subsequent reconciliation.

## 5. Rule E: Props Destructuring and Default Values

### Source Code

```ts
interface Props {
  name: string
  age?: number
  onClick: (id: string) => void
}

export function Greeting({ name, age = 18, onClick }: Props) {
  const label = `${name} (${age})`
  return <button onClick={() => onClick(name)}>{label}</button>
}
```

### Compilation Target

- For the user, this is normal TS destructuring;
- For Fict, it needs to maintain tracking of the original `props` source.
- **Rest destructuring** is lowered to a runtime helper so that lazy prop getters stay intact.
- **Spread into components** preserves reactivity by wrapping reactive entries as getters.

Named component prop expressions containing calls have a shared memo boundary.
The compiler initializes that memo in prop evaluation order, including unread
props; multiple consumers receive the same object or function result. Later reads
recompute only when a tracked dependency changes. Ordinary initialization errors
keep their authored exception position. An unavailable async graph read is cached
and suspends the consuming binding when read, preserving the synchronous component
setup ABI. Direct reactive reads keep their getter path, and passing a function
value does not invoke it. The public `prop(() => expression)` helper remains lazy.

### Processing Steps

1. "Desugar" destructuring in function parameters into internal variable bindings, and keep a `props` source reference (visible only during compilation).

   Conceptually:

   ```ts
   function Greeting($__props: Props) {
     const name = $__props.name
     const age = $__props.age ?? 18
     const onClick = $__props.onClick
     // ...
   }
   ```

2. Trace read/write behavior of `name` / `age` / `onClick` back to the `__props` source:
   - If props change at the runtime layer (e.g., parent component state change), memo / effect / binding can track the latest value.

3. Do not expose `__props` at the type level, keeping the IDE experience natural.

4. Component spreads keep reactive props (compiler inserts lazy getters/memoizers automatically):

   ```tsx
   const payload = { value: count } // count is $state
   return <Child {...payload} /> // value is wrapped as getter

   const obj = { ...payload } // nested spread supported
   return <Child {...obj} />

   // Factory objects wrapped in useMemo are also unwrapped:
   const obj = useMemo(() => ({ value: count }))
   return <Child {...obj()} />
   ```

5. Rest/merge helpers (runtime) exist for edge cases:
   - `mergeProps(...sources)` merges multiple props objects, preserving getters and override order (later wins). The compiler will emit it only when needed; call it yourself only for truly dynamic/unknown shapes built at runtime.
   - `prop` is the public helper for rare needs:
     - Mark specific reactive fields on a dynamic object the compiler cannot inspect.
     - Memoize a heavy computation you explicitly control (`prop(() => expensive())`).
     - Preserve laziness when spreading/merging runtime-built objects with unknown keys.

---

## 6. Rule F: JSX Dynamic Binding

For each JSX element:

```tsx
<button disabled={!isValid} onClick={submit}>
  {label}
</button>
```

The compiler will:

1. Generate an "instance structure" for that element:
   - Native DOM creation logic
   - Dynamic binding list

2. Create `BindingNode` for each dynamic position:

   ```ts
   interface BindingNode {
     id: string
     kind: 'prop' | 'child' | 'event'
     elementId: ElementId
     updateFn: (value: any) => void
     deps: (SourceNode | MemoNode)[]
   }
   ```

3. In runtime:
   - When `deps` change, call `updateFn` to perform DOM operations.

### Authored JSX text whitespace

JSX text containing a line terminator follows the standard JSX authored-text
rules before template extraction: indentation is trimmed, non-empty lines are
joined with one space, and formatting-only lines are omitted. The element name
does not opt out, so raw multiline text inside `<pre>` is normalized too. Use an
expression string when exact whitespace matters:

```tsx
<pre>{'first\n  second'}</pre>
```

Authored tabs normalize to ASCII spaces. Only CR and LF create normalization
boundaries; non-breaking spaces and Unicode line/paragraph separators remain
data. Same-line authored spaces and explicit expression strings are preserved.

---

## 7. Rule G: $effect Dependencies and Lifecycle

### Source Code

```ts
$effect(() => {
  document.title = `Count: ${count}`
})
```

### Compilation Behavior

1. Collect dependencies used in the effect function body (read `$state` and memo).

2. Create `EffectNode`:

   ```ts
   interface EffectNode {
     id: string
     deps: (SourceNode | MemoNode)[]
     fn: () => void | (() => void | Promise<void>)
   }
   ```

3. Runtime semantics:
   - First run: Execute `fn` after the DOM of the owner is mounted and its refs are set, and record the
     returned cleanup (if any). An effect without an owner, for example at module level, runs at once.
   - When any `deps` change, after all DOM bindings of that change:
     1. Call previously recorded cleanup (if any)
     2. Execute `fn` again, record new cleanup
   - When `fn` changes one of its `deps` after it read it, the effect runs again in the same way, whether
     or not something reads the new value before `fn` returns.

The compiler emits `__fictUsePostEffect` in components and hooks, and `createPostEffect` elsewhere. A
setup statement that reads state, such as `console.log(count)`, is not a `$effect`: it runs in its place
during setup, and again together with the DOM bindings (`__fictUseEffect`).

### Async Effect

```ts
$effect(async () => {
  loading = true
  const res = await fetch(url)
  data = await res.json()
  loading = false
})
```

Rules:

- Dependency collection only happens during the "initial synchronous execution phase", i.e., parts before `await`;
- Reads after `await` will not append dependencies (consistent with most frameworks);
- If precise control of async lifecycle is needed, rewrite to explicit cleanup pattern.
- TypeScript signatures only accept synchronous callbacks for `$effect`; using `async` will surface a type error to nudge you toward splitting work or moving reads before the first `await`.

---

## 8. Rule H: Conservative Downgrade and Warning

For the following cases where the compiler cannot safely perform fine-grained analysis, fallback to conservative mode:

- Dynamic property access: `obj[key] = value`, where `key` comes from runtime.
- Passing to black-box functions: `thirdPartyMutation(user)`, which might modify the object arbitrarily.
- Using highly dynamic language features like `eval` / `with` / `Proxy`.

Strategy:

1. **Conservative Subscription**: Establish coarse-grained subscription to the entire object / larger scope state. Reads through a dynamic key and calls of black-box functions stay live this way.
2. **Diagnostic**: Explain what the compiler assumed. A diagnostic with the severity Info is a hint and never blocks a build. Code whose output would keep an old value is an error under `strictGuarantee`: a write to a dynamic key of shallow state, for example, does not notify its consumers.

Developers can locally turn off Fict's smart behavior via escape hatches like `untrack` / `"use no memo"`.

---

## 9. Rule I: Component-Scoped State vs. Module-Scoped Store

### `$state` — Component-Only

Module-level `$state` is **forbidden**. `$state` must be created inside a component or hook (`useX`) body so ownership and disposal follow that component. This ensures:

- Automatic cleanup when the component unmounts
- Clear ownership semantics
- No accidental global state leakage

Hook-style helpers named `useX` may create `$state`, but they must be invoked at the top level of a component or another `useX` helper (not inside loops/conditionals) so the compiler can attach them to the correct render context.

Stateful hooks execute during setup. A reactive value argument such as
`useCounter(count)` would supply a snapshot; it does not make the hook run again.
The compiler reports `FICT-S002` as an error for that argument. Use
`useCounter(untrack(() => count))` for an intentional initial value. For live input, define the hook
to call a function that it receives, such as a manual signal accessor:

```tsx
import { $state } from 'fict'
import { createSignal } from 'fict/advanced'

function useTotal(readInput) {
  let local = $state(10)
  const total = local + readInput()
  return { total, increment: () => local++ }
}

function Counter() {
  const input = createSignal(1)
  const result = useTotal(input)
  return <button onClick={() => input(input() + 1)}>{result.total}</button>
}
```

A hook may also take a getter such as `useDouble(() => count)`. Its reads stay live when the
hook calls the getter from a consumer: a function that it returns, a getter or method of the
object that it returns, or the callback of a `$memo` or `$effect`. `$memo`/`$effect` callbacks that
call the parameter do not report `FICT-M001`/`FICT-E001`. A value that the hook computes from the
getter during its setup, as in `const first = read()`, is a one-time value and reports `FICT-R006`
when a reactive consumer shows it.

The compiler follows hooks of the same module precisely. For a hook of another module it assumes
that every function and getter of the result can read what the getter reads. Call them in JSX or in
`$memo(() => ...)`. A setup value such as `const total = cart.total()` reports `FICT-R006`.

The info diagnostic `FICT-R005` names getters that the compiler cannot follow completely. It is not
reported when a same-module hook only calls the parameter, with no arguments, from a function it
returns directly, a getter or method of the object literal it returns directly, or the callback of
a top-level `$memo` or `$effect`, or forwards it unchanged to another hook of the module that meets
the same rule.

```tsx
function useDouble(read) {
  return {
    get value() {
      return read() * 2
    },
  }
}

function Counter() {
  let count = $state(1)
  const double = useDouble(() => count)
  return <button onClick={() => count++}>{double.value}</button>
}
```

Only same-module hooks proven to be straight-line computations without reactive
allocations, derived reactive locals, unknown calls or control-flow regions may
participate in inferred memos. Imported hooks have setup semantics even when their
return metadata is available. Disabling `strictGuarantee` permits the snapshot
with a warning; it never permits repeating stateful setup in an inferred memo.

### `$store` — Module-Level Allowed (from `fict`)

For **global/shared state** use cases, `$store` from `fict` **is allowed at module scope**:

```ts
// store.ts — Module-level $store is VALID
import { $store } from 'fict'

export const globalState = $store({
  user: { name: 'Alice', address: { city: 'London' } },
  theme: 'dark'
})

// Component.tsx — Use the module-level store
import { globalState } from './store'

function UserProfile() {
  // Direct mutation is reactive
  const updateCity = () => globalState.user.address.city = 'Paris'
  return <div>{globalState.user.address.city}</div>
}
```

### Key Differences

| Aspect          | `$state`                          | `$store`                  |
| --------------- | --------------------------------- | ------------------------- |
| Import          | `'fict'`                          | `'fict'`                  |
| Module scope    | ❌ **Forbidden** (compiler error) | ✅ **Allowed**            |
| Reactivity type | Signal (getter/setter)            | Proxy (deep reactive)     |
| Nested mutation | ⚠️ Requires immutable update      | ✅ Direct mutation works  |
| Lifecycle       | Follows component                 | Manual / module singleton |
| Best for        | Component-local state             | Shared/global stores      |

### Notes

- Module-level `$state` (and any derived values that depend on it) produce a **hard compilation error**.
- Derived values defined in a component compile to memos by default (unless `"use no memo"` disables auto-memoization).
- `$store` uses runtime Proxy for deep reactivity, but **derived values consuming `$store` are automatically memoized** by the compiler, just like `$state` derivations.

- When reading derived values:
  - JSX / effect / event / plain usage read the current memo value.
  - Supported control-flow return shapes are lowered into reactive branch bindings.

---

## 10. Rule J: Lazy Evaluation of Conditional Derivation

Typical scenario:

```ts
const heavy = expensiveComputation()
const show = someFlag

if (show) {
  return <HeavyPanel data={heavy} />
}
```

Optimization Strategy (Optional):

- If `heavy` is only used within the Region where `show` is `true`, and there are no other usages;

- Condition can be inlined in memo:

  ```ts
  const $viewState = createMemo(() => {
    if (!show) return { show: false, heavy: null }
    return { show: true, heavy: expensiveComputation() }
  })
  ```

- Prevent calculating `expensiveComputation()` when `show === false`.

This is a "good but not mandatory" optimization, which can be part of subsequent iterations.

Implementation note: The compiler performs conservative cross-block constant propagation for
compiler-generated temporaries by default.
Inlining note: Single-use derived values may be inlined with default options
(including user-named ones), subject to the value, movement and ownership proofs above.
Use `$memo` to keep a user-named derived value as an explicit memo.
Hook note: Hook-like functions (explicit `useX` or inferred hooks using `$state`/`$store`)
do not inline user-named derived values by default, to preserve accessor return shapes.
`optimizeLevel: 'safe'` is the default and leaves authored algebraic expressions
unchanged. The opt-in `'full'` profile propagates proven local constants, folds
supported literal expressions, and applies proven logical, conditional, comparison,
and strictly semantics-preserving identities. It preserves unknown arithmetic such as
`value + 0` and `value * 0`, and preserves evaluation of identical conditional
branches. Coercive expressions such as `- -value` remain authored because removing
their `ToNumeric` operations would change values, types, exceptions, or user-visible effects.
Benchmarking and optimizer evidence are owned by the Rust compiler crates and
the release-native evidence pipeline. Run `pnpm guardrails:rust-crates` for
crate/largest-file budgets and `pnpm release:compiler:verify` for native
runtime, ABI, bundler, and package checks. The release workflow retains paired
performance/RSS and output-size evidence; the retired TypeScript optimizer
benchmarks and HIR snapshot baselines are not 1.0 gates.
Warning escalation: `warningsAsErrors` (boolean or list of diagnostic codes) and
`warningLevels` let you turn warnings into errors or suppress specific codes.
`warningsAsErrors: true` covers every warning. Diagnostics with the severity Info only become
errors when the list or `warningLevels` names their code.
Set `strictReactivity: true` to escalate the `FICT-R006` control-flow fallback diagnostic into a
hard build error by default.
R006 suppression for reactive return control flow is derived from the verified EmitIR
`ConditionalReturn` capability, not from a diagnostic-side prediction. Consequently,
`lazyConditional: false` preserves authored control flow but reports R006 for reactive branch
returns because no runtime re-execution capability is emitted.
`strictGuarantee` is enabled by default for fail-closed compilation: non-guaranteed
reactivity diagnostics are treated as hard errors and cannot be suppressed/downgraded.
This includes setup values that stop following their state (`FICT-R006`), reads that an effect or
memo cannot track (`FICT-R005`), reactive arguments that a hook or portal reads once (`FICT-S002`),
hook results that lose their accessors (`FICT-H002`), props fallback shapes, and changes of shallow
state that its setter does not see (`FICT-M`, `FICT-H`). Code that stays live is accepted: values
and closures that go to functions the compiler does not follow, native element spreads and dynamic
reads produce hints at most.
Production compilation (`NODE_ENV=production`) forces `strictGuarantee` on even
when an integration passes `strictGuarantee: false`; use non-production builds
for migration experiments that intentionally exercise fallback behavior.
Set `strictGuarantee: false` only when intentionally opting out outside production.
CI/build pipelines can force strict mode via `FICT_STRICT_GUARANTEE=1`.
Guarantee boundary reference: `docs/reactivity-guarantee-matrix.md`.
Profile presets (dev/CI/prod): `docs/config-profiles.md`.

Purity annotations:

- `/* @__PURE__ */` (or `/* #__PURE__ */`) on a call expression marks it as pure for
  DCE/CSE/constant propagation. Example: `const x = /* @__PURE__ */ heavy();`
- `"use pure"` at the top of a file or function body marks the scope as pure, enabling
  more aggressive DCE/CSE for otherwise unknown calls and member reads.
  Impure primitives like `$state`, `$effect`, `render`, etc. are never treated as pure.

Scope purity does not override known built-in exceptions or allocation identity.
Built-in calls require a proven safe operation and argument combination before
DCE/CSE can remove or merge them. Binding rewrites require a single declaration,
and CSE values cannot cross independent switch-case entries. Files containing
direct `eval` or `with` skip these optimizations because static
references do not describe all of their binding reads and writes.

---

## 11. Rule K: Circular Dependency Detection

Fict must prevent cycles between derivations:

```ts
let a = $state(0)
const b = a + c
const c = b + 1
```

Handling:

1. After building the `DerivedNode` graph, run topological sort:
   - Detect if a cycle exists.

2. If a cycle exists:
   - Compilation error, pointing out relevant expression locations.
   - Hint error message as: "Detected cyclic derived dependency between X and Y".

---

## 12. Rule L: Getter Cache within Same Synchronous Block

When a getter-derived is used multiple times within the same synchronous execution block:

```ts
const click = () => {
  console.log(expensive)
  console.log(expensive)
}
```

The compiler can rewrite it as:

```ts
const click = () => {
  const __exp = $expensive()
  console.log(__exp)
  console.log(__exp)
}
```

Avoid duplicate calculation. This can be part of compilation optimization without affecting semantics.

---

## 13. Rule M: Deep Modification Warning

For objects/arrays declared with `$state`, if deep property assignment is detected:

```ts
let user = $state({ addr: { city: 'London' } })
user.addr.city = 'Paris' // ⚠️ Compilation Warning
```

Compiler should:

1. Output warning: "Direct mutation of nested property won't trigger update. Use spread or $store."
2. Give correction suggestion: `user = { ...user, addr: { ...user.addr, city: 'Paris' } }`

---

## 13. Compilation Pipeline Overview

1. **Parse TS/JSX and resolve lexical bindings with OXC.** The Rust frontend accepts TypeScript syntax. A Vite project with TypeScript installed can supply checked array-receiver facts. Use `tsc --noEmit` to check application types.
2. **Mark Imports: Identify `$state`, `$effect`, `$store`, `resource`, etc.**
3. **Build Scope Info** (Function, Block, Module)
4. **Scan `$state`** → Generate `SourceNode` set
5. **Static Data Flow Analysis**:
   - Mark expressions dependent on `SourceNode` → `DerivedNode`
   - Identify `$effect` / JSX dynamic bindings → usage list

6. **Build Dependency Graph**:
   - `SourceNode → DerivedNode → Effect/Binding`
   - Handle cross-module memo
   - Apply Region grouping (control flow)

7. **Apply Rules C–L**:
   - Memoization + control-flow branch bindings
   - Control flow grouping
   - Cycle detection
   - Conservative downgrade & Warning

8. **Generate Runtime Call IR**:
   - Similar to: `createState`, `createMemo`, `createEffect`, `createBinding`, etc.

9. **IR → JS Output**:
   - Generate final code according to target runtime API (`@fictjs/runtime`)

---

## 14. Boundaries: When "Not To Be Smart"

Fict's principle is:

> **Be as smart as possible where semantics are certain; once uncertain, choose to be honest and loud.**

Therefore:

- If you write unconventional/highly dynamic code, Fict will:
  - Guarantee semantic correctness as much as possible (no random optimizations)
  - Tell you via warning "I can only be crude here"

- If you want to completely turn off analysis for a file/function:
  - Use the directive `"use no memo"` (file-level or at the top of a function block) to disable memo/region grouping and fine-grained lowering while still rewriting `$state` reads/writes.
  - Or use `untrack` for smaller untracked sections.

This Spec itself will be constantly corrected with implementation:
**The final criterion is the balance of "User Intuition + Implementability + Performance".**

---

## 15. Appendix: Formal Semantics (v1.0)

This section defines the "contract" for v1.0. These rules are enforced by the compiler.

### 15.1 State Semantics

1.  **Top-Level Only**: `$state(v)` defines a storage cell. It is valid **only** at the immediate top level of a component or hook (`useX`) function body (never at module scope).
    - **Illegal**: Inside `if`, `for`, `while`, `do`, `switch`, ternary. (Compiler Error)
    - **Illegal**: Inside nested functions/callbacks (including event handlers). (Compiler Error)

2.  **Assignment & Aliasing**:
    - `x = v` where `x` is a `$state` variable compiles to `x(v)` (write).
    - `x` appearing in an expression compiles to `x()` (read).
    - When a direct function initializer or direct function assignment establishes
      that the stored value is callable, `x(args)` invokes that value and compiles
      to `x()(args)`. An optional call such as `x?.()` compiles to `x()?.()`; it
      does not test or invoke the backing signal accessor directly. Otherwise an
      explicit `x()` remains the low-level accessor read supported by existing
      code.
    - **Aliasing**: `const y = x` creates a **reactive getter** `() => x()`.
      - The getter model keeps `y` live across updates.
      - To create a **snapshot**, use an explicit escape such as `untrack(() => x)` (or future helper).
    - **Destructuring**: `const { x } = $state(...)` is **illegal**. The compiler errors rather than emitting a silent snapshot.

### 15.2 Derived Value Semantics

1.  **Implicit Derivation**: `const y = x * 2` is automatically memoized by default, regardless of usage (JSX/effect/event/plain), unless `"use no memo"` disables auto-memoization.
2.  **Opt-out / Explicit Memo**: With `"use no memo"`, derived values are lowered as plain getters/expressions. Use `$memo` / `createMemo` to opt back into caching.
3.  **Closures & Events**:
    - **Rule**: A closure created in the component body that reads `$state` (e.g., `const onClick = () => console.log(count)`) always reads the **live** value.
    - **Implementation**: The compiler ensures `count` inside the closure becomes `count()` (getter), not a captured variable.
    - To capture the setup value, use `const snap = untrack(() => count); const fn = () => snap`. A derived `const live = count()` continues to track the signal.
4.  **Control Flow Branch Reactivity**: When a signal or derived value is **read at runtime** in supported control-flow return shapes (e.g. sequential `if-return`, `switch-return`, and equivalent `try` return branches), the compiler emits reactive branch bindings so branch output updates without full component re-execution. If the branch body itself must be re-executed because of active branch reads, the runtime remounts that branch output instead of performing a partial DOM patch. Note: simply defining a derived (`const x = signal * 2`) does not trigger this; runtime reads in control flow do.
5.  **Control Flow Regions**: A top-level `if`, `switch`, loop or `try` of a component or hook that does nothing except assign locals is lowered into one memo, so the locals stay live in JSX, closures, `$memo` and `$effect`. The locals must be declared with `let` in the same body before the statement and assigned by no other statement. The statement contains no `return`, `await`, hook call, visible effect or uncaught `throw`. Setup itself runs once: a statement after the region that reads a local, including `return { label }` in a hook, reports `FICT-R006`, while a returned getter or closure stays live. Statements that do not meet these conditions and depend on state report `FICT-R006`.
6.  **DX Notes (control flow + closures)**:
    - Branch-local bindings stay branch-local: SSA + structurize restore `let`/assignments at merge points. In supported branch returns and accessor/callback consumers of a live region, reads observe the active path; direct hook-owner snapshots are diagnosed instead of being claimed as live.
    - Render memos are invoked (`__fictUseMemo(...)()`) to build DOM with the current branch values; slot ordering is stable as long as hooks stay top-level (compiler errors on conditional hooks).
    - Region grouping may be broader for perf heuristics, but it does not change semantics—at worst it recomputes more than necessary; it will not mix distinct branch locals.

### 15.3 Effect Semantics

1.  **Scope**: `$effect` registers a side effect that tracks dependencies.
2.  **Timing**: The first run starts after the DOM of the component is mounted and its refs are set. It shares one order with `onMount` callbacks: those of child components first, then in source order. A change runs the effect again after all DOM bindings of that change, in the same flush. On the client, an effect's writes update the DOM and refs before the next effect runs, including during mount. Synchronous server HTML reflects setup values. Effects of suspended content start when the content is shown. An effect without an owner starts at once. Setup has finished when an effect starts, so it reads the last value that setup gave to a plain local. `createEffect` runs its callback at once in every place.
3.  **Tracking**: Sync reads of `$state` / derived memos within the function are tracked.
4.  **Untracked**: Reads after `await` or inside untracked scopes are not tracked.
5.  **Missing elements**: An effect that reads state only after it found the element of a `ref` does not subscribe to anything while that element is missing. This is an error (`FICT-R005`) when state decides whether the element is rendered, and for every element of the component in `createEffect` during setup.
6.  **Placement**: `$effect` must be at module or component top level (similar to hooks). Conditional/looped `$effect`, or `$effect` inside nested functions/callbacks, is **illegal** (Compiler Error).

### 15.4 Loop Semantics

1.  **Keyed List**: `items.map(item => ...)` inside JSX is lowered to `createKeyedList(getItems, keyFn, renderItem)`. When no `key` prop is present, the compiler falls back to index keys and emits `FICT-J002`.
2.  **No State in Loop**: As per 15.1, you cannot create new `$state` sources inside a loop.
3.  **Derived in Loop**:
    - `for (let item of list) { const label = item.name; ... }`
    - If `label` depends on a signal, it is a local derived value. The compiler treats this as a "fresh" derivation for each iteration.

### 15.5 Ambiguity Resolution

- **Destructuring**: `const { id } = $state({ id: 1 })` is **Illegal** (Compiler Error).
  - Rationale: Destructuring would create a static snapshot `id` (the number 1), losing reactivity immediately. To prevent user confusion, this pattern is forbidden.
- **Destructuring aliases of existing state**: `let state = $state({ count: 0 }); const { count } = state;`
  - Read: rewritten to a memoized getter (`count` reads `state().count`), so JSX/logic stays reactive.
  - Write: assignments/`++` to `count` are disallowed. Replace the original shallow signal value immutably (for example, `state = { ...state, count: state.count + 1 }`) or use `$store` when nested mutation is required.
  - Correct Usage: `const s = $state({ id: 1 }); const id = () => s.id;` or usage in JSX `{s.id}`.
- **Read-only state aliases and derived declarations**: Direct aliases and compiler-managed `const` values declared from state are read views, not independent setters. `alias = ...`, `alias++`, `alias += ...`, pattern writes, and captured closure writes are compile errors. Projected mutations such as `alias[key]++` use the `FICT-M` policy: warning in explicit fallback mode and error under `strictGuarantee`. Method calls follow the same policy unless the method only reads its receiver. For a proven built-in receiver, the compiler knows this from its contract. For an unknown receiver, a name that only reads in every built-in family that has it, such as `get` or `map`, is assumed to read and reported as a hint, while known collection/date/typed-array mutators and names that no built-in family defines are errors. A direct, syntactically recognized built-in `$state<T>` or binding annotation contract, or a same-family initializer and replacement chain, can retain receiver proof. `$store` remains the deep-reactive alternative. Reassign the original state root or introduce a new non-reactive local instead. An explicitly mutable `let` initialized from a computed state value is an ordinary snapshot; when a reactive consumer reads a reassigned local that stores a reactive read, the compiler reports `FICT-R006`. Binding identity, rather than identifier spelling, determines this rule, so shadowed parameters remain mutable locals.
- **TypeScript receiver proof obligation**: Direct array, tuple, and unshadowed built-in family syntax in a `$state<T>` type argument or a binding/parameter annotation is an explicit caller-owned receiver contract. For example, `$state<number[]>(value)` and `let rows: number[] = $state(value)` both prove an array receiver; a parameter `rows: number[]` proves calls on that parameter. The compiler does not insert a runtime family check. Values violating the contract are outside `strictGuarantee`. This trust is syntactic and binding-specific: an RHS assertion such as `$state(value as number[])`, a local type alias such as `$state<Rows>(value)`, or a shadowed built-in name does not establish proof. Nor does a parameter annotation automatically transfer through an unannotated `$state(seed)` call. Without a proof, the name of the method decides, as described above. See the [executable receiver contract examples](./collection-receiver-contract.md).
- **Blackbox Functions**: Passing `$state` to a function `fn(state)` passes the _current value_. `fn` cannot subscribe to updates unless it receives a getter or signal object (`$store` from `fict`).
- **Function arguments**: When you pass a `$state` accessor to an arbitrary function (e.g. `someFn(count)`), the compiler rewrites it to a snapshot (`someFn(count())`). A proven primitive argument is a copy: `fmt(count)`, `format(count + 1)` or `save(count)` in an event handler is accepted for any callee, because the callee cannot retain or mutate the state and the compiled call reruns in its memo or effect. Proof follows the component-local state and every assignment to it, so a state that may hold an object, or that another module may write, is not primitive. Unshadowed primitive coercions (`String`, `Number`, `Boolean`, `parseInt`, `parseFloat`, `isNaN`, `isFinite`), `Math` functions and `console` output methods accept any argument, and `JSON.stringify` (without a replacer function), `Object.keys`, `Object.getOwnPropertyNames` and `Array.isArray` read an object state without keeping it. Other non-primitive arguments emit `FICT-S002` as a hint: the result stays live, but the compiler cannot check whether the callee keeps or changes the object. Reactive arguments of stateful hooks and portal targets from state are read once, so `FICT-S002` is an error for them.
- **Callback escape**: Closures read the current value whenever code runs them. For unknown hosts and object slots, the compiler adds the hints `FICT-R002` / `FICT-R005`. Two uses are errors. An `$effect` or `$memo` that reads a state only after an `await`, or only in a callback of `setTimeout`, `queueMicrotask` or `Promise.then`, does not run again for it (`FICT-R005`). A value that setup keeps from code which received a closure is a one-time snapshot (`FICT-R006`), except when the callback returns nothing or the function is named `debounce` or `throttle`. `$memo(() => ...)` keeps such a value live. Functions of the same module are followed: a declaration that hands such a closure to a function which only computes its result is an ordinary derived value, and one whose function changes outer storage or passes the closure on to other code runs once, in setup order.
- **Hook return members**: Same-module and metadata-backed imported hooks use the same structured return rules. Signal and memo members remain compiler-managed accessors: read them as values, call a signal member to use its setter contract, and never replace or delete the accessor property. Store members allow nested property writes/deletes, but replacing or deleting the store member itself is a compile error. Implicit derived memos use the same return metadata as explicit `$memo` values, including forwarded members and direct returns. A direct accessor or one flat object/tuple level is supported; nested raw accessors report `FICT-H002`. So do slots or whole results that the `return` computes from reactive state and results that a reactive condition selects, because setup evaluates them once; return a derived `const` instead. A result with accessors can get another name or be returned from another hook, but passing the whole object to a function, a component, a spread or a container reports `FICT-H002`, because only the compiler knows which members to call. `const total = useCart().total` binds the accessor like destructuring does, while an expression that calls a hook and reads its accessor in one step reports `FICT-R006` outside JSX. Setup runs each hook call once, also when the call is part of a derived value or of JSX (`const label = usePrefix() + props.name`, `{useCart().total}`); only the reads of its result are repeated.
- **Hook destructuring**: Flat object and tuple declarations preserve those contracts, including renamed bindings, tuple holes and immutable result aliases. For example, `const { count: n, doubled, increment } = useCounter()` reads `n` and `doubled` as values in expressions, effects and closures; `n(n + 1)` uses the returned signal setter. Plain callbacks retain their function identity, stores retain proxy identity, and destructured memos remain read-only. Defaults, rest, nested targets and computed keys report `FICT-H002`; retain the result object and use explicit member access for those cases.
- **Package hook metadata**: Imported hooks from third-party packages are opaque unless the package publishes Fict metadata through `package.json#fict.metadata` or `package.json#fict.exports`. Without metadata, hook return reactivity is not recovered across the npm boundary. Metadata lists accessors and stores, not functions or getters: when a hook of another module returns a function that reads its own state, `const { total } = useCart(); const sum = total()` keeps the first result without a diagnostic. Call it in JSX or `$memo`.
- **Arrays**: `$state` is a shallow signal. Array mutation (`push`, index writes, and `length` assignment) does not invoke its setter and therefore is not tracked as a signal write. It uses `FICT-M`: an error under `strictGuarantee` and a warning only in explicit fallback mode. Replace the array immutably (for example, `rows = [...rows, value]`, `rows = rows.map(...)`, or `rows = rows.slice(...)`) or use `$store` for deep mutation tracking.
- **Refs**: Both ref callbacks (`ref={node => el = node}`) and ref objects (`ref={divRef}`) are supported. Choose callbacks for inline capture; use objects for reuse and cleanup semantics.

### 15.6 Illegal Patterns (Compile Errors)

- `$state()` or `$effect()` inside loops/conditionals or nested functions/callbacks.
- Destructuring a `$state` return value.
- Assigning directly to the return of `$state()` (must assign to an identifier).
- `$effect` outside top-level placement (module/component body).
- JSX spread children (`<div>{...items}</div>`) produce `FICT-J005`. Render an expression child instead.
- The compiler reports `FICT-J006` when HTML parsing would close an enclosing paragraph or dynamic table rows or columns need an explicit section. Static table rows and columns are grouped in `tbody` and `colgroup` in both DOM backends.

Ordinary JavaScript array literals preserve holes, and ordinary variable declarations and
assignments support nested destructuring. Reactive props and hook-result destructuring have
additional restrictions described in the reactivity guarantee matrix.

## Native compiler resource bounds and measurements

Native transform, analysis and scan requests check parsed syntax before semantic analysis or recursive adapter walks. A nonrecursive traversal rejects paths exceeding 512 nested syntax structures or 4,096 chained nodes with `FICT-RESOURCE-LIMIT`, a source span and a suggestion to split the generated source. These are AST traversal budgets, not counts of source lines or JSX tags. Flat binary/logical expressions and `if` chains use the chain budget; wide modules and punctuation inside strings do not consume nesting depth.

Owned compiler operations run on a scoped worker with a 64 MiB stack, including synchronous requests. Nested adapter calls reuse that worker. The depth check and the worker stack serve separate purposes: the check bounds later recursive walks, while the stack makes those bounded walks independent of Node main-thread, libuv-worker and Rust-test stack sizes. N-API panic containment is installed on the compiler worker so panic payloads remain private. The depth check runs after OXC parsing; it is not a replacement parser or a claim of isolation from arbitrary native faults.

Successful transforms include `frontend`, `metadata`, `lowering` and `codegen` entries in `stats.stageDurationsNs`, alongside the existing core pass entries. These timings expose work previously absent from the phase report. They exclude request conversion and result serialization; sum-of-phases is not the full API wall time. Dependency fixed-point counters describe worklist generations rather than whole-graph copies.

`scripts/benchmark-native-generated-code.mjs` runs the reported generated-code shapes in isolated Node processes against an explicitly selected addon. It reports every sample, diagnostics, process status and per-stage counters. See [the item 29 comparison](./bug-29-generated-code-performance.md) for the saved baseline, reproduction commands and measured limits.
