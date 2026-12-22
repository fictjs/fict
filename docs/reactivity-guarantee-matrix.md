# Reactivity Guarantee Matrix

This matrix defines the current guarantee boundary for Fict compiler behavior.
For v1.0, this document is the normative Reactivity Contract. Every
`Guaranteed` row must have a passing strict-mode test, and every `Fallback` row
must have an explicit default behavior plus a diagnostic that is blocked by
`strictGuarantee`.

- `Guaranteed`: expected to remain reactive and predictable under `strictGuarantee`.
- `Fallback`: non-production opt-out builds may emit migration output whose update semantics or granularity are not guaranteed; these diagnostics are errors by default under `strictGuarantee`.
- `Unsupported`: compile-time rejected patterns.
- `Out of model`: runtime/external behavior outside compiler guarantees.

## Enforce In CI

```bash
FICT_STRICT_GUARANTEE=1 pnpm build
```

`FICT_STRICT_GUARANTEE=1` forces compiler `strictGuarantee` globally (even when options opt out).
Production compilation (`NODE_ENV=production`) also forces `strictGuarantee` on;
dev/test migration experiments may opt out only outside production.

## Matrix

| Category     | Pattern                                                                                           | Contract                                                                                                                           | Diagnostic / Failure Mode    |
| ------------ | ------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------- | ---------------------------- |
| Guaranteed   | Top-level `$state`/`$effect` in component or hook body                                            | Reactive and supported                                                                                                             | N/A                          |
| Guaranteed   | Reactive derived bindings (`const doubled = count * 2`)                                           | Reactive and supported                                                                                                             | N/A                          |
| Guaranteed   | Non-JSX component root values (props/children, text, arrays and map expressions)                  | An owned reactive child binding tracks the root value and preserves its SSR hydration range                                        | N/A                          |
| Guaranteed   | JSX event handlers capturing reactive values                                                      | Supported (non-escaping closure)                                                                                                   | N/A                          |
| Guaranteed   | Common synchronous iterator callbacks (`map`/`filter`/`forEach`) capturing reactive values        | Supported (non-escaping callback host)                                                                                             | N/A                          |
| Guaranteed   | Supported branch returns (`if-return` / `switch-return` / equivalent `try` returns)               | Reactive branch bindings under default `strictGuarantee`                                                                           | N/A                          |
| Guaranteed   | Structured hook control flow whose outputs are read by returned closures/accessors                | Declarations and control flow execute together in one live memo region; captured reads stay current                                | N/A                          |
| Guaranteed   | Official `createSelector` with a synchronous source and equality depending only on its arguments  | Source is tracked in its owning root; intact named, namespace, and local import aliases share the contract                         | N/A                          |
| Guaranteed   | Proven arrays, immutable aliases, shallow copies, and dynamic element reads                       | Array replacement and index changes update consumers; fresh outer copies can be edited before replacement                          | N/A                          |
| Guaranteed   | Setup statements that only edit a derived container before anything reads it                      | The edits run together with the derivation, so every rebuilt container has them                                                    | N/A                          |
| Guaranteed   | State, stores and derived `const` values that a hook returns unchanged, whole or as flat members  | Callers read the same accessors through a declared result, destructuring or one selected member                                    | N/A                          |
| Fallback     | Component root values mixed with setup, mutation or suspension, or unsupported statement branches | Blocked by default; opt-out builds retain setup-time snapshots                                                                     | `FICT-R006`                  |
| Fallback     | Component control-flow story blocks assigning locals consumed by JSX                              | Blocked by default; opt-out builds emit a reactive region memo                                                                     | `FICT-R006`                  |
| Fallback     | Component story blocks containing `try`/`catch`                                                   | Blocked by default; closed opt-out shapes emit a reactive region memo                                                              | `FICT-R006`                  |
| Fallback     | Hook control-flow outputs read directly by the hook owner                                         | Blocked by default; opt-out output materializes a one-time value snapshot                                                          | `FICT-R006`                  |
| Fallback     | Reassigned `let`/`var` storing a reactive read, then read by JSX, memo/effect or a returned value | Blocked by default; opt-out output keeps the one-time setup snapshot                                                               | `FICT-R006`                  |
| Fallback     | Local object or array property storing a reactive read used by JSX, a memo, an effect or a return | Plain property reads do not subscribe to changes. Compute a derived value or use `untrack` for an intentional snapshot             | `FICT-R006`                  |
| Fallback     | Other setup edits of a container that depend on reactive state or follow a derived read           | Blocked by default; opt-out output runs the edit once. Build the container in one derived `const`                                  | `FICT-R006`                  |
| Fallback     | Component props parameter replaced by a copy                                                      | Blocked by default; opt-out output keeps the one-time copy. Use `mergeProps(defaults, props)`                                      | `FICT-R006`                  |
| Fallback     | `const` initialized by an assignment, or by code whose reads the compiler does not follow         | Blocked by default when a reactive consumer reads it; opt-out output keeps the setup value. Run it in JSX                          | `FICT-R006`                  |
| Fallback     | Hook result computed from reactive state in the `return`, or selected by a reactive condition     | Blocked by default; opt-out output hands callers the setup value. Return a derived `const`                                         | `FICT-H002`                  |
| Fallback     | Hook call and accessor read in one expression                                                     | Blocked by default; opt-out output reads the accessor once. Declare the result or one member first                                 | `FICT-R006`                  |
| Fallback     | Props destructuring fallback shapes (rest/computed/nested dynamic)                                | Blocked by default; allowed only in non-production opt-out builds                                                                  | `FICT-P001` - `FICT-P005`    |
| Fallback     | JSX built imperatively inside loop bodies                                                         | Blocked by default; opt-out builds render the loop once as a static fallback (no reactive updates) and warn                        | `FICT-R006`                  |
| Fallback     | Reactive value escape to unknown call boundary                                                    | Blocked by default; allowed only in non-production opt-out builds                                                                  | `FICT-R002`                  |
| Fallback     | Reactive closure/callback escape to unknown or async host                                         | Blocked by default; allowed only in non-production opt-out builds                                                                  | `FICT-R002`, `FICT-R005`     |
| Fallback     | Call-based, late-inferred hook-accessor, or unsupported control-flow fallback                     | Blocked by default; allowed only in non-production opt-out builds                                                                  | `FICT-R006`                  |
| Fallback     | Native element spread with unknown shape                                                          | Blocked by default; allowed only in non-production opt-out builds                                                                  | `FICT-J003`                  |
| Fallback     | Escaped state lifetime risk                                                                       | Blocked by default; allowed only in non-production opt-out builds                                                                  | `FICT-S002`                  |
| Unsupported  | `$state` / `$effect` inside loops or conditionals                                                 | Compile-time error                                                                                                                 | Placement validation error   |
| Unsupported  | `$state` / `$effect` inside nested functions                                                      | Compile-time error                                                                                                                 | Placement validation error   |
| Unsupported  | Invalid `$state` assignment patterns (`const {x} = $state(...)`)                                  | Compile-time error                                                                                                                 | Macro usage validation error |
| Out of model | `eval` / `new Function` / highly dynamic reflection                                               | Not statically provable                                                                                                            | No full guarantee            |
| Out of model | Runtime value violates a direct built-in receiver type contract                                   | `$state<T>` and direct binding/parameter annotations are caller-owned proof obligations; the compiler adds no runtime family check | Native JavaScript failure    |
| Out of model | External direct DOM mutation / unstable external node ownership                                   | Runtime invariant may be broken                                                                                                    | No compiler guarantee        |
| Out of model | Third-party package hooks without `package.json#fict` metadata                                    | Import stays opaque; compiler cannot recover hook return reactivity                                                                | No auto-recovery guarantee   |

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
  closure or passing arbitrary objects through an unknown callback host.
- A synchronous callback passed directly to Fict's imported `untrack` can pass
  proven primitive component-local state as an explicit snapshot. Proven primitive
  snapshot results and their immutable aliases can be passed to ordinary helpers.
  This permission does not cover mutable object identities, retained reactive
  closures, unknown writes, or async callback continuations.
- `strictReactivity` is narrower than `strictGuarantee`; it focuses on the `FICT-R006` control-flow fallback.
- `strictGuarantee` blocks suppression and downgrade for covered guarantee diagnostics.
- Set `strictGuarantee: false` only when intentionally opting out of fail-closed guarantees outside production.
- Where a fallback has reactive lowering, tracked active branch reads remount branch output instead of attempting partial DOM patching. DOM identity inside that branch is not guaranteed.
- Structured synchronous hook control flow can export mutable locals through a live memo region when every declaration can move with the dispatcher and the construct contains no authored `return` or `throw`. Loop accumulators and loop-local counters are recomputed atomically. Reads inside returned closures/accessors stay current; an immediate hook-owner read such as `return { heading }` or `const cfg = { heading }` materializes a one-time snapshot and emits `FICT-R006`.
- JSX built imperatively inside loop bodies cannot be re-executed per iteration, so opt-out builds lower it as a one-shot static render. Every iteration paints correctly on mount, the section never updates afterwards, and the compiler emits a loop-specific `FICT-R006` warning. Use a list expression (`items.map(...)` inside JSX) for reactive lists.
- A `return` inside a story block (or a throw not caught within the block itself) still disqualifies region memoization; only throws caught by the block's own `catch` handler are contained.
- Runtime no longer treats plain zero-argument functions as reactive getters. Compiler-generated getters are explicitly marked; hand-authored low-level getters must use `reactive(fn)`.
- `Promise.then` / `catch` / `finally` callbacks are async host boundaries, not guaranteed synchronous iterator callbacks.
- Package hook reactivity across npm boundaries requires compiler metadata generated by the package build and declared through `package.json#fict.metadata` or `package.json#fict.exports`.
