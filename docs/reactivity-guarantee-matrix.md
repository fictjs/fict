# Reactivity Guarantee Matrix

This matrix defines the current guarantee boundary for Fict compiler behavior.
For v1.0, this document is the normative Reactivity Contract. Every
`Guaranteed` row must have a passing strict-mode test, and every `Fallback` row
must have an explicit default behavior plus a diagnostic that is blocked by
`strictGuarantee`.

- `Guaranteed`: expected to remain reactive and predictable under `strictGuarantee`.
- `Hint`: a diagnostic with the severity Info. It names something that the compiler assumes but cannot check, and never blocks a build.
- `Fallback`: non-production opt-out builds may emit migration output whose update semantics or granularity are not guaranteed; these diagnostics are errors by default under `strictGuarantee`.
- `Unsupported`: compile-time rejected patterns.
- `Out of model`: runtime/external behavior outside compiler guarantees.

## v1.0 inference freeze

Through the v1.0 release, keep the set of implicit reactive forms fixed. In
particular, defer new rules that infer subscriptions through aliases, escaping
callbacks, mutations or dynamic dispatch. Keep explicit reactive primitives
available when a program falls outside this matrix.

Continue to fix violations of the existing contract, including stale output,
repeated side effects and misleading diagnostics. An optimization may choose
a smaller implementation of an existing binding if it preserves its observable
behavior and keeps the general path for uncertain inputs. Development tooling
may describe existing bindings without changing which expressions subscribe.

Revisit extensions after v1.0 through an RFC describing the author-visible
rule, counterexamples, fallback, diagnostics and cost.

## Enforce In CI

```bash
FICT_STRICT_GUARANTEE=1 pnpm build
```

`FICT_STRICT_GUARANTEE=1` forces compiler `strictGuarantee` globally (even when options opt out).
Production compilation (`NODE_ENV=production`) also forces `strictGuarantee` on;
dev/test migration experiments may opt out only outside production.

## Matrix

| Category     | Pattern                                                                                                                                  | Contract                                                                                                                           | Diagnostic / Failure Mode     |
| ------------ | ---------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------- | ----------------------------- |
| Guaranteed   | Top-level `$state`/`$effect` in component or hook body                                                                                   | Reactive and supported                                                                                                             | N/A                           |
| Guaranteed   | `$effect` that works on the elements of its component                                                                                    | Starts when the DOM is mounted and refs are set; runs again after the DOM shows a change                                           | N/A                           |
| Guaranteed   | Reactive derived bindings (`const doubled = count * 2`)                                                                                  | Reactive and supported                                                                                                             | N/A                           |
| Guaranteed   | Non-JSX component root values (props/children, text, arrays and map expressions)                                                         | An owned reactive child binding tracks the root value and preserves its SSR hydration range                                        | N/A                           |
| Guaranteed   | JSX event handlers capturing reactive values                                                                                             | Supported (non-escaping closure)                                                                                                   | N/A                           |
| Guaranteed   | Common synchronous iterator callbacks (`map`/`filter`/`forEach`) capturing reactive values                                               | Supported (non-escaping callback host)                                                                                             | N/A                           |
| Guaranteed   | Supported branch returns (`if-return` / `switch-return` / equivalent `try` returns)                                                      | Reactive branch bindings under default `strictGuarantee`                                                                           | N/A                           |
| Guaranteed   | Top-level `if`/`switch`/loop/`try` of a component or hook that only assigns `let` locals                                                 | Declarations and control flow execute together in one live memo region; reads in JSX, closures, `$memo` and `$effect` stay current | N/A                           |
| Guaranteed   | Official `createSelector` with a synchronous source and equality depending only on its arguments                                         | Source is tracked in its owning root; intact named, namespace, and local import aliases share the contract                         | N/A                           |
| Guaranteed   | Proven arrays, immutable aliases, shallow copies, and dynamic element reads                                                              | Array replacement and index changes update consumers; fresh outer copies can be edited before replacement                          | N/A                           |
| Guaranteed   | Setup statements that only edit a derived container before anything reads it                                                             | The edits run together with the derivation, so every rebuilt container has them                                                    | N/A                           |
| Guaranteed   | State, stores and derived `const` values that a hook returns unchanged, whole or as flat members                                         | Callers read the same accessors through a declared result, destructuring or one selected member                                    | N/A                           |
| Guaranteed   | Reactive values passed by value to any function (`format(props.price)`, `save(user)`)                                                    | The compiled call runs again when the value changes. The compiler does not check whether the callee keeps or changes an object     | Hint `FICT-S002`, `FICT-R002` |
| Guaranteed   | Reactive closures passed to any function, unless setup keeps the result                                                                  | The closure reads the current value whenever the callee runs it                                                                    | Hint `FICT-R002`, `FICT-R005` |
| Guaranteed   | Native element spreads (`<input {...rest} />`) and reads through dynamic keys                                                            | The whole object is tracked                                                                                                        | Hint `FICT-J003`, `FICT-H`    |
| Guaranteed   | Methods of built-in names that only read (`text.trim()`, `rows.map(...)`)                                                                | Live. For a receiver of unknown type, the compiler assumes the built-in method                                                     | Hint `FICT-M`                 |
| Fallback     | Component root values mixed with setup, mutation or suspension, or unsupported statement branches                                        | Blocked by default; opt-out builds retain setup-time snapshots                                                                     | `FICT-R006`                   |
| Fallback     | Control-flow blocks that depend on state and do more than assign locals                                                                  | Blocked by default; opt-out output runs them once                                                                                  | `FICT-R006`                   |
| Fallback     | Control-flow outputs that setup reads, or that a hook returns as values                                                                  | Blocked by default; opt-out output materializes a one-time value snapshot                                                          | `FICT-R006`                   |
| Fallback     | Reassigned `let`/`var` storing a reactive read, then read by JSX, memo/effect or a returned value                                        | Blocked by default; opt-out output keeps the one-time setup snapshot                                                               | `FICT-R006`                   |
| Fallback     | Local object or array property storing a reactive read used by JSX, a memo, an effect or a return                                        | Plain property reads do not subscribe to changes. Compute a derived value or use `untrack` for an intentional snapshot             | `FICT-R006`                   |
| Fallback     | Other setup edits of a container that depend on reactive state or follow a derived read                                                  | Blocked by default; opt-out output runs the edit once. Build the container in one derived `const`                                  | `FICT-R006`                   |
| Fallback     | Component props parameter replaced by a copy                                                                                             | Blocked by default; opt-out output keeps the one-time copy. Use `mergeProps(defaults, props)`                                      | `FICT-R006`                   |
| Fallback     | `const` initialized by an assignment, or by code whose reads the compiler does not follow                                                | Blocked by default when a reactive consumer reads it; opt-out output keeps the setup value. Use `$memo` or run it in JSX           | `FICT-R006`                   |
| Fallback     | Setup value taken from a function that received a reactive closure, an imported reactive reader function, or a function of a hook result | Blocked by default when a reactive consumer reads it; opt-out output keeps the setup value. Use `$memo` or run it in JSX           | `FICT-R006`                   |
| Fallback     | State that an effect or memo reads only after an `await` or in a deferred callback                                                       | Blocked by default; a change of that state does not run the callback again. Read it before                                         | `FICT-R005`                   |
| Fallback     | State that an effect reads only when a conditionally rendered element of a `ref` exists                                                  | Blocked by default; a run without the element subscribes to nothing. Read the condition before the element                         | `FICT-R005`                   |
| Fallback     | Hook result computed from reactive state in the `return`, or selected by a reactive condition                                            | Blocked by default; opt-out output hands callers the setup value. Return a derived `const`                                         | `FICT-H002`                   |
| Fallback     | Hook call and accessor read in one expression                                                                                            | Blocked by default; opt-out output reads the accessor once. Declare the result or one member first                                 | `FICT-R006`                   |
| Fallback     | Whole hook result with accessors passed to a function, component, spread or container                                                    | Blocked by default; the receiver gets accessor functions instead of values. Pass the members                                       | `FICT-H002`                   |
| Fallback     | Props destructuring fallback shapes (rest/computed/nested dynamic)                                                                       | Blocked by default; allowed only in non-production opt-out builds                                                                  | `FICT-P001` - `FICT-P005`     |
| Fallback     | JSX built imperatively inside loop bodies                                                                                                | Blocked by default; opt-out builds render the loop once as a static fallback (no reactive updates) and warn                        | `FICT-R006`                   |
| Fallback     | Reactive argument of a stateful hook, or portal target from state                                                                        | Blocked by default; it is read once. Pass a getter, or `untrack` an intentional initial value                                      | `FICT-S002`                   |
| Fallback     | In-place change of shallow state or of a derived container, including writes to dynamic keys                                             | Blocked by default; no setter runs, so consumers do not update. Replace the value or use `$store`                                  | `FICT-M`, `FICT-H`            |
| Fallback     | Call-based, late-inferred hook-accessor, or unsupported control-flow fallback                                                            | Blocked by default; allowed only in non-production opt-out builds                                                                  | `FICT-R006`                   |
| Unsupported  | `$state` / `$effect` inside loops or conditionals                                                                                        | Compile-time error                                                                                                                 | Placement validation error    |
| Unsupported  | `$state` / `$effect` inside nested functions                                                                                             | Compile-time error                                                                                                                 | Placement validation error    |
| Unsupported  | Invalid `$state` assignment patterns (`const {x} = $state(...)`)                                                                         | Compile-time error                                                                                                                 | Macro usage validation error  |
| Out of model | `eval` / `new Function` / highly dynamic reflection                                                                                      | Not statically provable                                                                                                            | No full guarantee             |
| Out of model | Runtime value violates a direct built-in receiver type contract                                                                          | `$state<T>` and direct binding/parameter annotations are caller-owned proof obligations; the compiler adds no runtime family check | Native JavaScript failure     |
| Out of model | External direct DOM mutation / unstable external node ownership                                                                          | Runtime invariant may be broken                                                                                                    | No compiler guarantee         |
| Out of model | Third-party package hooks without `package.json#fict` metadata                                                                           | Import stays opaque; compiler cannot recover hook return reactivity                                                                | No auto-recovery guarantee    |

## Explicit async declarations

Named `$async` declarations have the [explicit async contract](./async-declarations.md):
const bindings, synchronous producers, tracked inputs, graph readiness, owned
cancellation, and distinct value/accessor metadata. Template and VNode consumers
use the same graph protocol. Unsupported placement, async/generator producers,
result writes and Preview resumability fail closed. Native `await` continuations
and async component return values are not implicitly made reactive.

## Notes

- The [executable receiver contract](./collection-receiver-contract.md) covers
  direct annotations, assertions, aliases and shadowed names. A parameter family
  proof does not automatically transfer through an unannotated `$state(seed)`.
- Direct `T[]`, tuple, and built-in receiver annotations carry the same family
  contract as `$state<T>`. Immutable aliases retain that family. A root array
  does not prove that an arbitrary nested property is another array. Replaced
  methods, constructors/species, and unknown receivers cannot prove a fresh copy.
  Editing a shallow copy's elements does not permit mutating their nested objects.
- Scalar results of intact built-in methods, such as `findIndex`, can be used in
  proven array index/count positions. This does not permit retaining an inserted
  closure.
- `untrack(() => value)` is an explicit snapshot. The compiler never reports a value for being
  stale when it was read inside a synchronous callback of Fict's imported `untrack`.
- `strictReactivity` is narrower than `strictGuarantee`; it focuses on the `FICT-R006` control-flow fallback.
- `strictGuarantee` blocks suppression and downgrade for covered guarantee diagnostics.
- Set `strictGuarantee: false` only when intentionally opting out of fail-closed guarantees outside production.
- Where a fallback has reactive lowering, tracked active branch reads remount branch output instead of attempting partial DOM patching. DOM identity inside that branch is not guaranteed.
- A live memo region needs `let` locals that are declared in the same component or hook before the statement and assigned by no other statement. Loop accumulators and loop-local counters are recomputed atomically. Reads inside JSX, `$memo`, `$effect` and closures stay current; an immediate read by setup such as `const text = label + '!'`, or `return { label }` in a hook, materializes a one-time snapshot and emits `FICT-R006`.
- JSX built imperatively inside loop bodies cannot be re-executed per iteration, so opt-out builds lower it as a one-shot static render. Every iteration paints correctly on mount, the section never updates afterwards, and the compiler emits a loop-specific `FICT-R006` warning. Use a list expression (`items.map(...)` inside JSX) for reactive lists.
- A `return` inside a story block (or a throw not caught within the block itself) still disqualifies region memoization; only throws caught by the block's own `catch` handler are contained.
- Runtime no longer treats plain zero-argument functions as reactive getters. Compiler-generated getters are explicitly marked; hand-authored low-level getters must use `reactive(fn)`.
- `Promise.then` / `catch` / `finally` callbacks run after the current computation. They read current values, but an effect does not subscribe to what only they read.
- Metadata of other modules lists reactive exports, hook accessors, stores, resources, and reactive reader functions (`reader` in schema 3). Call reactive reader functions in JSX, `$memo(() => ...)`, or `$effect`; storing their call result in component or hook setup for a reactive consumer fails closed with `FICT-R006` instead of silently freezing across module boundaries. Use `untrack(() => ...)` for an intentional one-time snapshot.
- A static member such as `api.read()` can carry a reader contract from an exported object literal (`export const api = { read }`). The last known data property determines the contract. An overriding spread, dynamic key, getter or later mutation can hide the reader. Use JSX, `$memo` or `$effect` when the value must stay live, even if no diagnostic appears.
- Package hook reactivity across npm boundaries requires compiler metadata generated by the package build. Use `package.json#fict.exportsV3` for reader contracts. Older declarations can describe basic reactive exports and hook results.
