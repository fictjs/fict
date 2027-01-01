# @fictjs/compiler

## 0.40.1

### Patch Changes

- Use the 0.40.1 native bindings with the matching compiler package. The Vite plugin now supplies package metadata for pre-bundled hooks, with no change to the compiler protocol.

## 0.40.0

### Breaking Changes

- Strict builds can now report `FICT-R006` when a setup value captures a reactive read through a static object member or a forwarding module. Read the value in JSX or `$memo` to keep it live. Use `untrack` for an intentional snapshot. Rebuild libraries to include member information in their existing `fict.exportsV3` metadata.

### Minor Changes

- Use the smaller HTML renderer for verified render roots and their unkeyed wrappers. The Vite plugin can also verify direct named and default imports within a single production client build.

### Patch Changes

- 1aaa711: Use the lightweight text binding for direct JSX reads of local state when every write produces a string, number or bigint. A dynamic value, a foreign namespace or a runtime without the optional helper keeps the general insertion path.
- 420cd36: Reuse one runtime binding index when resolving imported members, hooks and state declarations. Modules with many calls avoid repeated scans of the symbol table, including when TypeScript declarations are erased.
- 24c45ec: Recognize unkeyed component chains that lead to an HTML template, including named and default exports in the same application build. Shared components keep their namespace checks. Mutable or ambiguous calls and older runtimes keep the general renderer.
- 954d112: Use text insertion for proven scalar values passed to a single local component through a destructured prop. Keep reactive prop accessors, delegated event reads and normal insertion for uncertain values.
- b379a68: Use the same production HTML mount path for local `const` arrows and anonymous functions as for function declarations when every reference is a direct render root. Exported and shared components keep the namespace fallback.
- 1831c4e: Reuse the existing scalar proof for JSX text expressions such as `{count * 2}` and their single-use local derivations. Expressions that can invoke user code or change the kind of child still use general insertion.
- 4bde099: Preserve reader diagnostics through immutable copies, default member exports and synchronous wrappers in forwarding modules. A copied function keeps its reader contract while the result of calling it remains an ordinary value.
- 89dd3f8: Use indexed cleanup for inline delegated handlers on closed production templates. List rows keep their shared snapshot handlers. Older runtimes use the existing event listener call.
- 8d57dee: Keep same-module setup values live when a statically selected method or getter of a constant object is proven to read manual signals without side effects. This includes simple aliases, destructuring and pure wrappers. One-time work and explicit `untrack` calls retain their original evaluation behavior. When a getter or custom prototype could replace the method, setup calls still run only once.
- 234a8de: Track synchronous readers exposed through static properties of exported object literals. Consumers now diagnose stale setup snapshots with `FICT-R006` and recognize these reads inside `$memo` and `$effect`. Rebuild libraries to publish the new facts in their existing schema 3 metadata.
- 25ecd76: Mount a shared HTML component through the smaller template renderer when its binding and return value are proven. Its other callers keep the SVG, MathML and hydration fallback.
- 649aa32: Report which immutable local exports return HTML templates when mounted directly. Graph hosts can reuse this information for verified named and default imports in the same production build. Reactive metadata and the runtime fallback for older releases stay unchanged.
- 7967d7f: Withhold `FICT-M001` and `FICT-E001` when the compiler cannot rule out a subscription through an opaque import, dynamic dispatch or a getter. This includes older schema 3 packages that omit the imported object's member metadata. Unknown calls alone do not cause a setup snapshot error. Pure local callbacks and known non-reader exports still receive dependency advice.

## 0.39.0

### Breaking Changes

- Upgrade the runtime alongside the compiler. Newly compiled `$effect` callbacks use post-mount helpers. Move computations needed for initial HTML into setup.
- Strict builds can now reject stale setup values, reactive reads that occur only after a suspension, and snapshots returned by hooks. Keep live reads inside JSX or `$memo` and use `untrack` for deliberate snapshots.
- Rebuild server and client assets together to align fragment hydration boundaries. Resumability remains a Preview feature.

### Minor Changes

- 02ce1b0: Accept ordinary code under the default `strictGuarantee` and report only code whose output would keep an old value.

  These shapes compile now, because they stay live:
  - Reactive values and closures passed to functions the compiler does not follow: `formatPrice(props.price)`, `save(user)`, `localStorage.setItem(key, theme)`, `subscribe(() => count)`. `FICT-S002`, `FICT-R002` and the escape form of `FICT-R005` are hints with the severity `info`. Proven primitives report nothing, and the Vite plugin passes on which expressions TypeScript knows to be primitive.
  - Native element spreads such as `<input {...rest} />`, reads through dynamic keys, and methods whose built-in name only reads (`text.trim()`, `rows.map(...)`). `FICT-J003`, `FICT-H` and `FICT-M` are hints for them.
  - `$memo` callbacks and derived values that call unknown functions, throw, read `localStorage` or edit containers they create. `FICT-M003` reports visible side effects only.
  - A top-level `if`, `switch`, loop or `try` that only assigns `let` locals. The locals stay live in JSX, closures, `$memo` and `$effect`, and cleanup code reads their current value.
  - Helpers of the same file that are called several times, with plain and with reactive arguments.
  - Other names of a hook result (`const same = cart`) and copies of its members.

  These shapes report an error now, because they show an old or a wrong value:
  - `FICT-R005`: an `$effect`, `$memo` or `$async` callback reads a state only after an `await` or in a deferred callback, or the comparison of `createSelector` reads it.
  - `FICT-R006`: setup keeps the result of code that received a closure over state (`const label = format(() => count)`), or of a function taken from a hook result. Use `$memo(() => ...)`, call it in JSX, or take a snapshot with `untrack`.
  - `FICT-R006`: functions of the same file that store what a closure over state answers, as a cache does, and closures that setup runs after such a function stored them.
  - `FICT-R006`: values and closures that setup stores in an object or a class instance and reads back through a method.
  - `FICT-R006`: callbacks that write state into the items they receive, setup statements that repeat or undo a change when they run again, and objects with a one-time reactive field that are passed on as a whole.
  - `FICT-H002`: a hook result with accessors that is passed on as a whole, as in `<Summary cart={cart} />`. Pass the members, or return a `$store`.
  - `FICT-M`: in-place changes of state that a hook returned.
  - `FICT-M003`: a derived declaration that should start a timer, a connection or a subscription, but never runs, because only cleanup code or an event handler reads it: `const timer = setInterval(tick, delay); onDestroy(() => clearInterval(timer))`. Make the call in `$effect`.

  `warningsAsErrors: true` covers warnings but not hints. Name a code to enforce it: `warningLevels: { 'FICT-S002': 'error' }`.

- 246d70e: Run `$effect` after the DOM. The first run now starts when the component's DOM is mounted and its refs are set, in one order with `onMount`. After a change, the effect runs again once the DOM shows that change. Before, the first run was part of setup. Refs were empty then, so an effect that starts with `if (!ref.current) return` subscribed to nothing and never ran again.

  What changes for existing code:
  - State that the first run writes is not part of the first DOM or of synchronously rendered server HTML. It appears right after the mount. Compute such values during setup.
  - An effect reads the last value that setup gave to a plain local, not the value at the place of the effect.
  - Effects of suspended content start when the content is shown.
  - `createEffect`, and setup statements that read state such as `console.log(count)`, still run at once.

  The compiler calls two new runtime helpers, `__fictUsePostEffect` and `createPostEffect`, so update `fict`, `@fictjs/runtime` and the compiler together. Packages that an older compiler built keep running with their old timing.

  `FICT-R005` now also reports an error when an `$effect` reads state only after it found the element of a `ref`, and state decides whether that element is rendered. Read the condition first: `if (!open || !panel.current) return`. For `createEffect`, which runs before the elements exist, it reports every such ref of the component.

- 3f040f1: Compile `onDoubleClick` to the browser’s `dblclick` event. Emit the correct attribute names for SVG presentation properties such as `letterSpacing` and `pointerEvents`, as well as `tabIndex` and `crossOrigin`.

### Patch Changes

- a251fbe: Report in-place edits of shallow state through aliases of built-in methods and through `Reflect.apply`. For example, `const push = Array.prototype.push` followed by `push.call(rows, item)` now reports `FICT-M` just like `rows.push(item)`.
- 7a61c53: Compile time no longer doubles with every `if`, `switch`, loop and `try` statement at the top level of a component or hook. A component with 20 of them failed with `FICT-PASS-BUDGET` before.
- 2caeef7: Bound the compiler's search for the origin of a value when recursive functions select properties of their own results. Compiling a traversal such as `return descend(node, depth - 1).child` now terminates regardless of branch order.
- fae2343: Keep early returns live wherever their condition comes from. The documented `const user = users.read(id); if (user.loading) return <p>Loading…</p>` failed with `FICT-R006` under the default `strictGuarantee`, and stayed at its first branch in opt-out builds. The same happened with a `$store` that the component creates and with a store or request that a hook returns, whole, in an object or in an array, also from another module. A `return` that chooses, as in `if (loading) return <Spinner />; return error ? <Failure /> : <Page />`, is supported too; it was reported, and opt-out builds kept the first choice or failed with `FICT-OXC-EMIT-CONDITIONAL-RETURN`.

  Do not evaluate a memo again when the only view that reads it renders again. A component that branches on the state of a `query` sent its failed request over and over, and never showed the error.

  Report `FICT-R006` in more places where setup keeps the first value of a hook result:
  - `const busy = usePosts().loading` takes a member of a store or request, which the hook creates, in the expression that calls the hook. Write `const posts = usePosts()` first.
  - A getter or function of a hook result that setup calls, as in `const total = cart.total()`, when the hook itself reads the state during its setup.
  - `let`, element and field writes with a value that is destructured from a hook result (`const { total } = useCart(); let next = 0; next = total + 1`).

  Fix the internal error `FICT-HIR-RUNTIME-BINDING` for a hook that returns a `$store` of its module when nothing in the file writes this store.

- 747c708: Call a hook once when the expression around it is computed again. `const label = usePrefix() + props.name` and `<p>{usePrefix() + props.name}</p>` called the hook again after setup when the hook had state of its own. That stopped with "Invalid hook call" (`FICT:E_HOOK_OUTSIDE_RENDER`), and the page kept the old text. Setup now runs each of these calls once, in source order, and only the reads of the result are repeated.

  JSX follows the accessors of such a result: `<p>{useCart().total}</p>` kept its first value before, and it is live now. Outside JSX, `const next = useCart().total + 1` still reports `FICT-R006`.

- fa5e146: Report `FICT-R006` when setup keeps a result from a helper that forwards a closure over changing state to a resource. Pass a value to the helper or use `reactive(() => id)` directly at the resource's `read` call.
- 274f39c: Report `FICT-R005` when a view depends on changing state captured only by a plain request function. Use `users.read(id)` or `users.read(reactive(() => id))` to request each new ID. Plain functions still reach the fetcher unchanged.
- e7c375a: Skip resource key and getter diagnostics in branches that cannot execute, including short-circuited expressions. Requests behind conditions that may change still receive the usual checks.
- 03291f2: Check synchronous getters passed to known resources for side effects. Strict builds report `FICT-R006` for `users.read(reactive(() => id++))`, which can repeatedly trigger its own request.
- ca4b756: Report `FICT-R006` when an optional call, a conditional expression or a selected literal field hides a fresh function key that could restart a resource request on each update. A saved view or a stable function key remains valid.
- 8c522ce: Read a cursor's previous value before replacing it in assignments like `cursor = cursor.child`. Assigning a variable to itself also preserves its existing references.
- aaab7a0: Reuse async source checks when compiling long chains of local aliases. Accessor identities, property reads, and conditional branches retain their distinct behavior.
- 9878fdf: Import compiler request and result types without loading ambient Node declarations. Projects with Node types still check the platform names accepted by the native loader.
- 1047403: Stop expanding a cursor assignment such as `node = node.next` once its binding cycle repeats. Adding unrelated variables no longer makes the compiler walk more links in that cycle.
- 2788e50: Check callback escapes through linked objects without enumerating every path around a cycle. Traversing a cursor and writing to a node no longer exhausts the storage analysis budget for ordinary property aliases.
- d9b67be: Use the declared receiver and argument positions for local methods named `call`, `apply`, or `bind` when checking whether a mutation can invalidate a reactive callback.
- 8348636: Account for omitted and explicitly undefined arguments when following local function effects. Parameter defaults now use the captured references and earlier arguments selected by that call.
- e5fcf47: Track writes and escapes through default values in destructured helper parameters when an object property or array element is missing or undefined.
- 1fc5abe: Reduce allocation when resolving long sequences of local copies. Keep the original lookup order when aliases loop back to an earlier value or pass through a property.
- 0f343f1: Track references returned by local functions when passed directly to another call. Writes and escapes through the selected fields now invalidate unsafe reactive callbacks just as they do when the result is assigned to a variable first.
- c4ea002: Keep references captured before a local object or array is replaced. Passing the replacement to a helper no longer exposes the old receiver unless the replacement still shares its contents.
- 8b51723: Keep callbacks local when a variable that previously pointed to a property or parameter is reassigned. Writes through the previous reference still trigger escape checks.
- adff265: Bound the analysis of recursive calls that walk several branches of an object. A recursive helper no longer makes unrelated calls expose their arguments. If distinct calls still generate too many paths, the compiler reports `FICT-PASS-BUDGET` before emitting code.
- a8acdcb: Avoid reporting an escaping callback when a parameter has been replaced with a fresh local container. A reference saved before the replacement still points to the original object.
- c15e768: Limit the work needed to follow branching chains of local return values. If the compiler cannot complete that analysis within its existing projection budget, it stops with `FICT-PASS-BUDGET`.
- 1f29617: Preserve the identity of objects read from shallow copies when the copy or one of its fields is later replaced. Callbacks saved through those objects still receive escape checks.
- ab61a46: Check the object receiving an assignment or `Reflect.set` when diagnosing escaping callbacks. Replacing a local field that held an external reference now stays local. Writes into shared objects reached through shallow copies still receive escape checks.
- e0512f8: Report invalid identifier escapes, string escapes and numeric separators as source errors when TypeScript lookahead would otherwise drop the diagnostic. Scanning, analysis and compilation now agree on these inputs.
- 9f91375: Record exported functions and hook-returned functions that synchronously read reactive state as `reader` entries in module metadata schema 3 (`exportsV3`), and fail closed with `FICT-R006` when an importing component or hook stores their call result in setup for a reactive consumer instead of reading them inside JSX, `$memo`, `$effect`, or `untrack`.
- 7379678: Report `FICT-R005` when an effect or memo first reads state through a helper in a deferred callback or after `await`. Synchronous reads through helpers, getters and array callbacks still count as tracked dependencies.
- abbc6dd: Preserve state setters in callbacks stored in a derived container. An event handler added with `actions.push({ run: () => count++ })` now updates subscribers when invoked.
- 4c62757: Keep setup edits that write outside a derived container out of its memo. Strict builds report `FICT-R006` when a consumer would depend on replaying an unsafe edit, including a write inside a helper or a sort comparator.
- 150a495: Keep marked getters and computed keys live for a local resource accessed through an optional receiver, a constant `'read'` key or a template without substitutions. Preserve short-circuiting and evaluate the original method lookup.
- be665df: Keep resource views live when a component reads a marked getter through a prop, context, object, class, or function. Both `const data = users.read(reactive(() => id)).data` and early returns on the view's loading state now follow the input. The getter does not subscribe a surrounding effect to the resource's dependencies.
- 5affeb3: Treat `users['read'](key)` like `users.read(key)` for a known resource. An ordinary field alongside a reactive key is evaluated once, and strict mode checks the key for repeated writes.
- 1ff9879: Keep resource inputs such as `users.read(id + 1)`, `search.read(toQuery(filters))`, arrays, and object spreads live in components and hooks. A plain object literal tracks each field separately, so changing the ID in `{ id: toKey(id), at: Date.now() }` keeps the original timestamp.

  Strict builds report `FICT-R006` when following a changing argument would repeat a write. Use `untrack(() => value)` for an intentional snapshot.

- 10f9e77: Keep a resource request up to date when a local helper, getter, or synchronous array callback reads a store passed to a hook or imported from another module.
- af486ff: Report `FICT-R006` when a reactive projection such as `users.read(() => 42).data` can start another request on every update. Store the function or the view in a setup constant to keep the key stable.
- 8d6389e: Read hook accessors through constant string and number keys while preserving event handlers. Strict builds report `FICT-H002` for unresolved keys in JSX attributes and component children where the receiver could get an accessor in place of its value.
- 58798aa: Hydrate components and render helpers whose JSX has no single root element. With `return <>{user ? children : <p>Log in</p>}</>`, `<main><Guard>...</Guard></main>` showed its content twice after hydration, or stopped with "Cannot read properties of null". A helper that was called in component children, in a prop or between array items, as in `<Card>Status: {badge()}</Card>`, took over the server nodes in front of it. Components with `<><button onClick$={...}>...</button></>` did not update after they resumed in Preview mode.

  The server puts every such fragment between two comments now, which adds 42 bytes of HTML for each, and the client claims it as one range. Deploy the server and the client build together.

  Content that waits for `$async` data, such as `{user ? <b>{user.name}</b> : null}`, hydrates on runtimes without `AsyncLocalStorage`, too. The edge build of `@fictjs/ssr` left out some markers there, and the element was empty after hydration.

- 9a0ccab: Hydrate JSX that follows other content in a list, and JSX that a function receives. After hydration, their content was missing, appeared twice or stood in the wrong order:
  - Lists that mix text and JSX, or JSX from several places, when a function returns them: `const highlight = text => split(text).map(part => part.hit ? <mark>{part.text}</mark> : part.text)`. This also applies to `flatMap`, `reduce`, `concat`, `reverse`, spreads and loops that call `push`.
  - JSX that is passed to a function: `quote(<em>{name}</em>)`, `join(<b>{a}</b>, <i>{b}</i>)`, `each(rows, row => <li>{row.name}</li>)`.
  - JSX from exported functions, which the compiler cannot follow to where it is inserted.

  Such JSX claims its server nodes when it is inserted. The server's HTML contains more comments for that, so deploy the server and the client build together.

- 0148eab: Hydrate JSX that exists before its place in the page is reached. These shapes showed their content twice, in the wrong order or not at all after hydration:
  - JSX that setup keeps from a function which the file cannot see through: an imported or returned function, a prop, or a member of a context value. `const badge = renderBadge(user); return <Card>Hello {badge}</Card>` is an example, and so are such values in an object, an array, a branch or a derived `const`, and JSX that a hook returns.
  - Props that a wrapper tests, splits or passes on: `{props.icon && <span>{props.icon}</span>}`, `const { icon, ...rest } = props` and `<section {...props} />`.
  - An `ErrorBoundary` whose content fails on the server, in the browser or in both, also in streamed HTML. The fallback appeared twice or next to the content.

  The server puts a comment in front of the fallback of a boundary that failed. Deploy the server and the client build together.

- c9b8deb: Keep `alias.page` live in a resource request when `const alias = state` refers to a hook parameter and another field uses `untrack(() => state.page)`. Only the untracked field keeps its initial value.
- c79a1c1: Call the accessor for every read of a derived value. An expression that read the same derived value twice, such as `size * size` or `Math.max(size, size)`, compiled the second read as the accessor function itself and rendered `NaN` or function source.
- 23c5c23: Reduce the native compiler download and installed size on Linux x64 (glibc and musl) and Windows x64. Host and release builds use the same size optimizations.
- 229ddff: Use the field values at each helper call to decide which destructuring defaults can run. Account for conditional deletion, inherited fields, and fields supplied by aliases or spreads.
- Trace static reader aliases, store destructuring, local helpers and anonymous default exports. Keep hook readers callable when destructuring them and preserve export names in schema 2 metadata. Keep local values in each memo or effect evaluation and track independent `classList` tokens in DOM templates.
- 2e667fb: Recognize a resource getter when setup marks the function with `reactive(get)` and passes a const alias to `read`. The same side effect checks now apply to the original function and its aliases.
- 47bc5a7: Allow `view.refresh()` on an intact resource view created with a reactive key. Refreshing the view does not mutate the state used as its input. Writes through the view's data still undergo mutation checks.
- 918cc7c: Stop accepting setup code whose result silently stays at its first value under the default `strictGuarantee`. These shapes now stay live or report an error:
  - Assignments that read the local itself (`let p = n * 60; p = Math.min(p, 100)`), short-circuit and ternary assignments (`active && (cls = 'on')`), and a `const` initialized by an assignment report `FICT-R006`. Returning such a local from a hook no longer crashes the caller in opt-out builds.
  - Setup edits of arrays, objects, `Set`, `Map` and `Date` run again with the derived container that they edit. Edits that cannot do so report `FICT-R006`, also when the consumer reads the container through another local, a helper function, a class, a factory or a module variable. Caches that return the same value with and without an earlier call are accepted.
  - `props = { size: 'md', ...props }` reports `FICT-R006`; `props = mergeProps({ size: 'md' }, props)` stays live.
  - A hook result that the `return` computes from reactive state, or that a reactive condition selects, reports `FICT-H002`. Return a derived `const` instead. `const total = useCart().total` is now live, and an expression that calls a hook and reads its accessor in one step reports `FICT-R006`.
  - A loop whose head calls a function that reads state follows the rules of a loop that reads it directly: `for (const item of visible()) rows.push(<Row item={item} />)` reports `FICT-R006`, and `for (const item of visible()) total += item.price` stays live in JSX.
  - A local alias of a callback prop calls the callback (`const run = onRun; run(value)`); it called the prop accessor before in opt-out builds.
  - A derived value keeps the plain locals that it read during setup, and values that a local function reads from a module `$store` stay live.

- 039874e: Restore earlier JSX attributes when a reactive spread stops providing a property. This works both for derived locals such as `<button disabled {...extra} />` and when a child forwards the spread through its props.
- 371ad47: Start a resource request without arguments during setup even when the result is initially hidden. Clicking `refresh` before showing the result now adds just one request.
- 1485978: Track the key and preserve ordinary fields when calling a local resource through a stable method alias, a destructured `read`, or `users.read?.(key)`. Strict builds also detect writes that would run again. Methods that may have been replaced outside the module keep their original arguments.
- 0f030af: Update every component that reads a context during setup. `const theme = useContext(Theme)` kept its first value when the component was in a list row, in a condition inside an element (`<div>{open && <Panel />}</div>`), in the children that a provider component puts into an element, or created through a variable (`<Is />`). The Provider renders its children again for these components now, as it did for all others. That creates their DOM nodes and state anew, so use `useContextAccessor()` or a `$store` for a value that changes often.

  Keep what setup takes from `useContextAccessor()` live. After `const theme = useContextAccessor(Theme)`, a component kept the first value of `const { color } = theme()`, `const color = theme().color` and `const label = () => theme().name; const text = label()`. The text `{useContextAccessor(Theme)()}` did not update either. The same holds for accessors that a hook creates in its `return` or takes from another hook, as in `const useTheme = () => useContextAccessor(Theme)`. `if (!theme()) return null` is accepted for the accessor of a custom hook and for `createMemo`.

  Report `FICT-R006` when setup keeps what a function or getter of a context value answered, as in `const total = cart.total()`, or a member of a `$store` that is the value. State that only such a function reads does not change the value, so the result stayed at its first value. Call the function in JSX or `$memo`. The Provider or the default value has to be in the same file, and a value that changes together with that state is accepted. The same report now covers functions that a hook takes from another hook, `useCart() ?? empty`, and an accessor that setup creates and reads in one step (`useContextAccessor(Theme)().color`). It checks hooks that are one expression, such as `const useBeta = () => useContext(Flags).beta`, and computed members, too. A hook that returns `theme()` instead of `theme` reports `FICT-H002`.

  Accept `useContext` from `fict/advanced` after an early return and in `$memo` and `$effect`, as from `fict`.

## 0.38.0

### Minor Changes

- fix

## 0.37.0

### Breaking Changes

- The compiler now writes module reactivity metadata using schema 2. Custom readers restricted to schema 1 must handle schema 2 to track resource exports and re-export origins. The compiler still reads schema 1.

### Minor Changes

- 824b9c1: Upgrade the compiler, runtime and build integrations together to 0.37.0.
  Applications using SSR, the router, or the webpack adapter should upgrade those
  companions to the 0.37 line in the same install.

  This release includes the fixes reviewed since 0.36.0. The runtime preserves list
  mount ordering, conditional scope identity, controlled form state, hydration ranges,
  and Suspense updates. The compiler preserves logical and fragment rendering semantics,
  reactive event dispatch, and immutable array provenance, and tightens hook and escape
  diagnostics. See `docs/bug-review-2026-11-10.md` for the itemized regressions.
  An option with an explicit empty value keeps that value when its label is rendered.
  Links retain their navigation destination when their click handler removes the owning VNode.
  Removing an HTML link destination clears its href attribute in production builds.
  A once event handler stays consumed across unrelated prop updates. Replacing handlers
  reuses their disposal registrations.
  TypeScript accepts string and number keys on components with application-defined props.
  Live VNodes respect later spread overrides and restore the latest underlying value
  when an override is disposed. Customized built-in elements retain their setters.
  Reactive option values fall back to the option label when removed. Controlled
  selects synchronize once per option update, and falsy handlers release listeners.
  Direct JSX factory calls check required and unknown component props.
  Independent spreads preserve shared refs until their last owner releases them,
  keep consumed once handlers inactive when an override is removed, and preserve
  detached link destinations and label associations. Imperatively created customized built-ins receive
  reflected values through their setters. Repeated boolean attribute writes repair
  external DOM changes.

### Patch Changes

- 9fb596c: Accept inline synchronous getters such as `useDouble(() => count)` passed to a same-module hook under strict guarantees, when the hook only calls the getter from a function or object getter it returns or from a top-level `$memo`/`$effect` callback. Storing the getter, calling it during setup or from external callbacks, async getters and imported hooks still report `FICT-R005`, and `$memo`/`$effect` callbacks that call such a getter no longer report `FICT-M001`/`FICT-E001`.
- 563a97e: Give actionable guidance for retained reactive values and callbacks. Recognize inline fallback functions on the official ErrorBoundary in compiler and lint diagnostics.
- 4063371: Keep derived values live when a getter on an aliased object reads reactive state.
- b23f7e9: Passing `$state` to an unshadowed primitive coercion (`String`, `Number`, `Boolean`, `parseInt`, `parseFloat`, `isNaN`, `isFinite`), a `Math` function or a `console` output method no longer reports `FICT-S002`. These calls read the value without keeping it, so `String(count)` and `$effect(() => console.log(count))` compile under `strictGuarantee`. Local, imported or aliased callees still report it.
- c2c03c5: Detect reactive snapshots that reach mapped, reduced, sliced or serialized array results. Keep ignored callback arguments and unrelated indexed reads outside the diagnostic.
- 54b9001: Copy edited slots at each array spread, including spreads in local push, unshift and splice calls. Preserve high sparse positions and distinguish self-copies from later writes.
- 50497ba: Track array elements supplied by property descriptors through iteration, movement and deletion. Preserve the difference between array iteration and copying enumerable object properties.
- 7aecd9f: Use the reaching array element at each read when diagnosing setup snapshots. Follow indexed writes, insertions, fills, removals and position changes without flagging unrelated slots or removed values.
- b6754b5: Track assignments to array slots that reach a call, an iterator, a destructuring pattern or an expanded argument list. Preserve earlier reads and discard definitively overwritten functions.
- fef77f9: Respect numeric property order and array length in Object.assign writes. Preserve reads of copied callbacks and reject unsafe prototype changes, escaped targets and accessor effects.
- ddf1bb5: Associate parameter initializers with their declaring function so nested callbacks read current reactive values.
- d3180df: Propagate reachable closure origins before tracing overlapping getter paths. Avoid enumerating exponentially many empty chains while preserving possible captures on live paths.
- 88b9413: Record direct getter reads for their effects without projecting the same nested return path at every declaration. Preserve result analysis at value consumers and avoid the redundant invocation snapshots on long getter chains.
- 07523e3: Resolve ternaries, short-circuit expressions and nullish defaults from the actual input of each synchronous JSX factory call. Keep an unknown input distinct from a missing one.
- 03e9e1a: Resolve spread arguments, rest parameters and iterated array holes for JSX component factories. Clear unresolved values between calls and bound expansion of repeated arrays.
- c90b167: Keep the original receiver, bound arguments and defaults when calling a function returned by a local factory. Forward late arguments to the captured receiver without re-evaluating the factory.
- 46f4445: Terminate static alias analysis for self-referential and mutually recursive getters. Distinguish a repeated resolution from a shorter remaining member path so valid chained reads still propagate their effects.
- 8283e9b: Scan disjoint intervals of the original write history when merging early component factory exits. Avoid scanning writes produced by the merges themselves.
- dd21b83: Check bound helper bodies for memo side effects when invoked and account for supplied arguments before evaluating defaults.
- 3303bdd: Recognize pure callbacks selected from single-use local objects, including spread and rest copies. Check the receiver of bind without running the callback or losing checks on subsequent invocations.
- cdb6cb7: Bound the alias work generated by repeated array spreads. Report FICT-PASS-BUDGET before allocating excessive storage for projected slots, in both strict and fallback builds.
- f2c62e4: Track getters read via the explicit thisArg of synchronous array callbacks. Respect an existing bound receiver and keep reduce seeds separate from receiver arguments.
- 0e60ebd: Inspect the getters and defaults evaluated by helper parameter and local destructuring patterns, including nested, computed and empty patterns. Keep unused callback fields lazy.
- 9d01a7b: Preserve ordinary field snapshots and live dependencies when an immutable resource argument is extracted into a named object or passed through a const alias.
- 4d6aaba: Skip inactive catch clauses when resolving JSX components, follow explicit throws to their handlers, and merge potential exceptions from calls and accessors.
- f18de0c: Stop reporting FICT-M003 for `$memo` callbacks that call `filter`, `map`, `find` and similar methods on an array literal. The callback itself is still checked for side effects.
- 993961e: `createPortal(() => <Content />, target)` accepts reactive content under `strictGuarantee`. The render callback runs in a render effect owned by the component that creates the portal, so it no longer reports `FICT-R002` or `FICT-R005`. Passing a reactive value as the portal target is still rejected.
- 1e72312: Read locally known class results from object and class getters with their actual receiver. Preserve paired accessors and materialize only enumerable own fields for spread and rest copies.
- 3b7d73d: Reject statically known class values reached through aliases, indexed or nested members, literal spreads and destructuring in JSX. Distinguish a copied reference from an object alias and honor later function replacements.
- 343e2e0: Reject a conditional JSX target when both alternatives are classes. Preserve shared object identities without assuming that distinct classes have identical static members.
- 4d0c829: Check class-valued JSX targets across nested destructuring assignments, evaluated defaults and fresh object and array rest copies. Use the same assignment target traversal for default dependencies and pattern writes.
- 67aa28c: Resolve a JSX tag when it is read. Apply synchronous calls in order, isolate writes in uncalled bodies, and retain the diagnostic location of each actual class use.
- 9c63ee1: Report `FICT-M003` for side effects in sorting and iteration callbacks on memo-local arrays. Keep pure local accumulators and comparators supported while checking custom methods and setters on local objects.
- d67cb39: Report writes through shallow state returned by a local getter after a branch or loop, or by a statically resolved object method.
- 1b5652b: Diagnose nested writes to shallow state returned by stable object accessors, destructured local methods, and functions held in literal arrays.
- a8cd897: Specialize keyed JSX rows from local array signals and stores when their array writes, method and uses are known. This retains the existing row bindings when a record changes or moves.

  Keep native method dispatch when an assignment exposes the replacement array.

- 828fa6e: Compare known primitive component factory arguments with strict equality before selecting a return value or applying a conditional write.
- 2e0d601: Compile JSX elements whose tag is a local reactive alias, such as `const Tag = props.as ?? 'div'`, when the element has a closing tag and dynamic attributes or children. A closing tag name is no longer planned as a separate reactive read.
- 6de518c: Compile components whose statement-level `if` or `switch` runs before a reactive early return. The early return keeps its reactive branch binding, and the earlier statement keeps the setup or `FICT-R006` fallback behavior it has without that return.
- 1fef9db: Preserve empty module specifiers for the module loader when compiling valid ECMAScript imports. Bundler metadata can resolve the empty string to a virtual module.
- fce60c3: Recognize a native event listener or timer paired with its cleanup in a synchronous effect or mount callback. A component can update its local state directly from the handler.
- 9f65aa1: Bound recursive property projections during callable and storage analysis. The compiler keeps explicit deep property reads and abandons incomplete execution proofs. Immutable histories that retain an earlier callback compile in both modes.
- 25be030: Allow a row's original key in a selector with the default comparator. Numeric and string keys retain their JavaScript identity.
- 1f65cea: Keep destructured props rest objects live in VNode output. Reads such as `rest.title` and forwarding with `{...rest}` now update with the parent prop when a component renders with `fineGrainedDom: false` or inside an `<svg>` or `<math>` foreign-namespace fallback.
- 4c0c76a: Resolve constant computed keys and getter/setter pairs consistently when checking reactive reads and memo side effects.
- 70d812a: Keep the string receiver proof of a `$state` updated by concatenation, so `text += '/'` or `text = text + suffix` no longer makes `text.trim()` or `text.padStart(4)` fail with `FICT-M`. Arithmetic updates such as `count *= 2` keep a number receiver; `count += value` keeps it only when `value` is known to be a number.
- f934775: Include moved callbacks when local array edits are conditional and deduplicate repeated copies of the same value.
- ea34411: Check default parameters and following arguments for the possible lengths of conditionally edited arrays, including forwarded and copied argument lists.
- c3dc023: Avoid exhausting the storage budget on convergent property aliases. Preserve distinct traversal histories, wildcard semantics, and the existing guard against growing projections.
- 163314e: Trace calls through copied or reflected methods back to the function selected at the read site. Preserve reactive dependencies and check external writes without treating an unused callback as an invocation.
- a0bcd2c: Observe getters during object spread, rest and enumeration. Detect external writes triggered by copied properties inside a memo.
- 6934124: Report FICT-R006 when an observed property was copied from reactive local storage by an object or array spread. Respect copy timing, enumerability, offsets and later overwrites.
- 8b915e8: Account for getters invoked by spreading, copying, enumerating or reflecting a helper argument. Preserve reactive reads on default receivers and reject memo side effects even through forwarding helpers.
- a41cbcc: Define each deferred class snapshot field and its restoration path together. Retain allocations made by the initializer while restoring the previous scope.
- d0f34e1: Avoid FICT-R006 when an invoked reader can only observe a value from before or after the reactive assignment.
- 4beda93: Expose filename and dirname for CommonJS file output. Report FICT-CJS-IMPORT-META-RESOLVE for the Node ESM resolver, which requires module output.
- 4690388: Keep derived values reactive when a synchronous reader is called through an immutable function alias, a bound function, `call` or `apply`.
- a6ade1b: Diagnose reactive callbacks retained by Object.create and descriptor definitions. Resolve nested aliases at the call site so later writes cannot attach callbacks retroactively.
- e02d930: Track the reactive reads of getters executed by nested destructuring, including assignment to ordinary mutable storage.
- aa19c4a: Track synchronous callback reads when a derived `const` destructures an iterator result directly, including nested and renamed bindings.
- aef88f6: Report `FICT-R006` when a reassigned destructured local or a local populated through a synchronous reader would leave JSX showing a stale value. Resolve Fict's `untrack` by its import binding when checking explicit snapshots.
- 6d3b3a2: Diagnose mutations of component setup data when a conditional return replays synchronous collection callbacks, collection mutators, or writes through Object and Reflect.
- 4df969b: Keep keyed rows for nested lists whose row values are plain arrays, so immutable outer row updates preserve the inner DOM and its input state. A row value with its own `map` still renders through that method.
- 98904f9: Follow reactive field writes performed by synchronous local helpers and nonempty array callbacks. Respect supplied arguments, active defaults, invocation order, skipped iterations and untracked callbacks.
- 0126265: Use the length after array removals for spread calls, applied calls, default parameters and sparse reductions.
- 3c3c056: Account for straight-line edits to isolated arrays when proving an iterator will skip its callback. Preserve eager argument evaluation, sparse find visits and explicit reduction seeds.
- 0138089: Resolve the metadata for an exact package subpath before falling back to a different entry with a newer schema.
- 76a937d: Keep the positions of spread elements when local arrays are edited before a callback reads them.
- 26cd678: Keep explicit primitive snapshots valid in property descriptors and prototype literals. Continue to diagnose closures returned from untrack that capture live state.
- 658a760: Follow a stored closure returned from a local factory at invocation time, preserving one-time setup and detecting memo writes.
- 6d267b9: Apply only the selected if, conditional or logical branch of synchronous setup calls. Keep both arms in the analysis budget and recompute choices for each invocation.
- 3514069: Check class-valued properties defined via Object or Reflect, including getter descriptors. Respect inherited members, enumerability and setter replacement when reading or copying JSX component namespaces.
- 2116658: Resolve immutable namespace aliases, destructured exports and constant member keys using the supplied reactive module metadata.
- 3f48838: Follow reactive imports and their derived values in resource arguments, including store fields accessed through namespace imports.
- d181a24: Report stale local values copied through for-of bindings and synchronous array callbacks. Respect the call site, overwritten values and intentionally untracked reads.
- 85a1282: Track stale values assigned through this by synchronous local methods and setters, including replacement methods, descriptor setters, aliases and explicit receivers. Exclude unselected inputs and unreachable assignments.
- 588f760: Follow a stored property or array element passed directly, by spread, or as part of a container into writes by local helpers. Keep result reads separate from writes and honor overwritten parameters.
- 77d9a6b: Propagate conditional throws through nested finalizers when resolving a JSX component. Preserve the normal path and respect returns from cleanup blocks.
- 33664c7: Keep the arguments of bound callbacks when they pass through local helpers, literal fields and array operations. Calls to different bindings of the same function now use their own argument lists.
- 043bef9: Account for arguments forwarded through call and apply when checking helper defaults, callbacks and mutable snapshots.
- 0da3983: Check callbacks forwarded through local parameters, aliases and nested closures when a memo invokes them. Callbacks that are merely stored or returned remain lazy.
- d242526: Re-evaluate spread positions when a forwarding helper receives a new array. Keep trailing callbacks, nested spreads and explicit receivers attached to the correct call.
- 9e662ba: Track reactive reads and external writes when a function returned by a getter is invoked directly, through an alias or as a callback. Selecting or binding the function alone does not run its body.
- 3521a27: Ignore unreachable class replacements in fixed conditionals, zero-iteration loops and short circuits. Resolve the selected JSX component from statically known boolean and nullish expressions.
- 2ee5505: Report conditional returns that would replay mutations of component setup data through aliases, synchronous local helpers, or mutating array methods.
- 0dd0a22: Do not unconditionally apply component writes after a conditional break or continue. Keep guaranteed writes outside the iteration.
- 60dd1e3: Respect break and continue when checking JSX component assignments in loops. Run applicable finalizers and keep the for update on continue.
- 7e5cefb: Preserve JSX property order for native migration-mode spreads that can override explicit children.
- 5972192: Preserve server DOM and pre-hydration input when a component prepares JSX children or mapped rows before rendering their parent.
- 8db70e4: Capture resource arguments at invocation time in ordinary JavaScript handlers. A component's live resource view still follows its inputs.
- aa39ddf: Resolve direct calls, reflected reads and destructured callbacks after statically sized array spreads without guessing unknown offsets.
- 501818a: Track reads and reject memo side effects through intact Reflect.apply calls. Resolve the actual receiver, bound arguments, conditional arity, default values and local aliases without invoking skipped defaults.
- 98b84f4: Avoid spurious FICT-R002 diagnostics for the target of intact Object.defineProperty and Object.defineProperties calls, including immutable aliases and returned targets. Continue to validate captured callbacks and shadowed methods.
- c970478: Follow getters and method calls on the actual objects passed to synchronous helpers. Keep array callback checks when a method can come from more than one receiver.
- 4acb7ac: Prevent isolated array mutations from replaying on each state update and changing the length or order. Preserve user-defined methods and externally observed effects.
- e695ec0: Preserve setup order for local writes performed through simple functions and fixed iterations. Retain automatic effects for captured storage, setters, and calls with other side effects.
- ade613a: Allow simple reactive readers inserted into isolated local arrays and called directly by synchronous map or forEach callbacks. Keep ownership diagnostics for escaped aliases, retained readers and replaced methods.
- a2ff989: Follow callback parameters supplied by literal arrays, including functions and accessors invoked while iterating. Distinguish reduction seeds, indices, comparator inputs and existing bound arguments.
- 20a290c: When multiple control paths throw to the same local handler, select JSX tags using their combined values and exclude unreachable normal completion.
- d5225ca: Keep earlier component factory exits separate from later writes and merge their results at the call boundary. Respect the scope of each finally block.
- 2932042: Keep keyed rows for `createSignal` lists in DOM template output when the signal is also read, exported or written with a computed value, such as `rows([...rows(), item])`. These lists previously rebuilt every row on each change without a diagnostic. The runtime keeps keyed rows while the getter returns a plain `Array` and otherwise calls the value's own `map`.
- 937067d: Resolve the generated CommonJS default export accessor to its collision-free declaration.
- ad72fe6: Truncate stale array entries on length writes and keep newly created holes distinct from live callbacks, including in isolated reader arrays.
- be6e93b: Account for callback values inserted, copied, removed or reordered by local array methods before a later iteration or function call.
- b68e9a4: Stop reporting `FICT-H` for computed keys on an object or array literal that a `$memo` or `$effect` callback, an event handler or another nested function creates and never rebinds. Counting into `const acc = {}` with `acc[word] = (acc[word] ?? 0) + 1` in a `for` loop no longer fails a strict build. Computed keys on state, on aliases of state, on values read out of such a container, on rebound `let` bindings and on containers declared directly in a component or hook body are still reported.
- cdb63e1: Check snapshots read inside synchronous helpers that receive local containers. Preserve call-site ordering, selected parameters, ignored reads and explicit untracked results.
- f51fe6f: Report FICT-R006 when a plain local property or array index stores a reactive value later consumed by JSX, a memo, an effect or a return. Preserve explicit snapshots, unrelated fields and event-only reads.
- 291b261: Avoid scope-escape errors for a synchronous local reader called with its own isolated receiver. Bound readers must stay within their owner, and retained or replaced functions keep their escape checks.
- 1588001: Recognize synchronous local field readers that consume a record property and return a scalar. Retaining the record or invoking an opaque callback remains an ownership boundary.
- f1d5869: Track a signal read through synchronous local data functions, including a route parser that splits a URL hash. The compiler keeps the original evaluation count of functions containing writes or opaque calls.
- f674da6: Compile JSX in authored CommonJS scripts through helper import lowering and validate the final CommonJS syntax.
- eb8f0d9: Allow mutating an array through safe local aliases inside a memo while continuing to reject external arrays, replaced methods and impure callbacks.
- d2d46fe: Reject `fill`, `copyWithin` and reflective object writes to external values in a memo. Keep writes to fresh local data containers available.
- f14a5c3: Check eager iterator callbacks for side effects even when the array is read through a local alias, a state binding or an outer variable.
- 4f64bef: Check effects in memo-local getters and method bodies at the point they run. Unused getters and closures remain lazy.
- 7d8f9c7: Follow immutable local aliases when checking memo writes and continue rejecting outer storage, prototype changes, accessors and invoked side effects.
- 0788bed: Stop reporting `FICT-M003` for writes to bindings a `$memo` declares itself. A loop may now update a local accumulator (`let sum = 0; for (const item of items) sum += item`) and fill a `const` array or object literal created in the memo with `push`, `out[i] = value` or `acc.total++`. Writes to outer variables, state, or nested values of such a local are still reported.
- f1518dc: Reject reflective operations inside memos when key conversion, property descriptors, receivers or prototype changes can run hidden user code. Retain proven local scalar writes.
- ddd76e9: Track alternate writes to local JSX components separately. Preserve a class diagnostic when all outcomes are classes and avoid treating a conditional replacement as an unconditional one.
- 4686901: Follow the last definition of a method selected from object spreads or Object.assign. Unrelated fields no longer hide reactive reads or writes inside that method.
- 3358981: Resolve this through the actual invocation of a local method or getter, including inherited arrow receivers, forwarded arguments, destructuring and explicit receiver overrides. Track reactive reads and memo side effects on that receiver.
- 213c13d: Report FICT-R006 when a mutable snapshot reads state through a local getter, method or indexed function.
- a4d3d8c: Check mutable snapshots consumed by getters and synchronous iterator callbacks without treating unrelated properties or thisArg as readers.
- 9a7d65e: Report `FICT-R006` when a scalar result, assignment default, or computed key captures reactive data in mutable storage. Follow subsequent copies and invoked readers, while respecting later overwrites and explicit snapshots.
- bf53ec5: Update the native compiler and its fuzz targets to the patched `serde_json` 1.0.157 dependency.
- 6c0c1e1: Retain nested getter reads in destructuring assignments when the source may have escaped and its data slots cannot be proven stable.
- e39f977: Keep nested method reads reactive when a method is updated through an alias or shallow copy. Match writes to the object actually reached, sharing a lazy index per compilation.
- 77af085: Reflect JSX `httpEquiv` and `acceptCharset` using their standard HTML attribute names.
- 974ac2d: Apply component destructuring writes from left to right. A later target or default observes earlier bindings, including repeated names, nested targets and missing fields. Share static pattern selection rules between execution and escape analysis.
- b674b62: Check plain-property transfers between bindings, aliases and data slots in evaluation order. Reuse a lazy index for reads and overwrites and preserve unrelated fields, event-only uses and explicit snapshots.
- 4024bfa: Stop reporting `FICT-R-ALIAS-WRITE` when a local declared with another value later stores state from a closure, such as `let latest = 0` followed by `latest = count` in an event handler. Only a local declared from state is a read-only alias; projected mutations of stored state, such as `stored.push(item)`, still report `FICT-M`.
- 9af59f9: Track explicit component factory returns at their execution point. Skip later writes, keep the selected value local to the call and run active finally blocks in order.
- 99843dd: Recognize directly bound component functions inside parentheses and transparent TypeScript expressions.
- 5b7dbed: Preserve server DOM and pre-hydration form input when JSX is queued in local arrays or prepared by a render helper from another module. Keep factory evaluation synchronous and preserve imperative DOM reads.
- 2dbb770: Preserve ESM top-level this through lexical arrows and keep ordinary function and class receivers when emitting CommonJS.
- 75848ac: Preserve a row value’s custom map method when an outer array is specialized.
- 6845c41: Keep an earlier plain local property write from undoing a later setup overwrite on every update. Continue tracking observable calls, setters and external writes.
- 1d22bda: Preserve the lexical scope of lazy prop defaults and let later parameters read earlier destructured props.
- 6004e61: Keep later local writes intact when only part of a descriptor batch is overwritten. Preserve a live sibling reached through a closure, getter or method and report FICT-R006 when replay would also restore an observed, overwritten value.
- 97f9d3c: Preserve server-rendered inputs and their drafts during hydration when JSX is prepared in a collection, object property, or local factory method.
- 5befe3b: Preserve the current store object when a for-in or for-of assignment writes through a derived or destructured receiver.
- 3eee4cb: Keep defaulted component parameters observable through the original JavaScript function length.
- ebfd03a: Respect source order for repeated native attributes and class/for aliases so earlier reactive writes cannot override the final value.
- a94536f: Preserve the undefined receiver of a directly imported template tag when lowering a module to CommonJS.
- afbb925: Treat parentheses and erased TypeScript wrappers around local literals, receivers and writes consistently. Preserve the original operation site for ordering and snapshot checks in both DOM backends.
- dcc8e08: Accept proven primitive state passed to any function, so an imported formatter such as `{fmt(count)}`, `fmt(count + 1)`, `save(count)` in an event handler or `encodeURIComponent(query)` no longer fails a strict build with `FICT-S002` or `FICT-R002`. The value is a copy the callee can neither retain nor mutate, and the call reruns when the state changes. `JSON.stringify` without a replacer function, `Object.keys`, `Object.getOwnPropertyNames` and `Array.isArray` also accept object state. Object state passed to an unknown function and stateful hook arguments are still reported, and the `FICT-S002` help now suggests passing primitive fields such as `String(user.name)`.
- 2587c8a: Allow a local data parser to read primitive state arguments without requiring a snapshot. A hash router can now write component state from a managed listener and derive its route with a plain function call.
- 069a4b7: Preserve parameter defaults after reflective array writes and deletion, including sparse holes, conditional edits, aliases, protected descriptors and explicit receivers.
- 22690e4: Carry intact array method proofs across a conditional whose value branches are both fresh arrays.
- 3b87eae: Publish the actual storage of module-level exports. Eager snapshots stay ordinary values and aliases of manual local accessors retain their accessor kind.
- 10f0357: Allow pure, statically resolved methods named `map`, `push` or other array methods in memos. Check the selected body and the callbacks it invokes.
- 136404a: Skip unused defaults when a supplied argument is provably defined. Check the callback position of synchronous iterators without treating their `thisArg` as another invoked function.
- 6b37285: Track reactive reads and memo writes when a helper invokes a default callback, including forwarded calls and returned closures. An explicit replacement callback keeps the unused default lazy.
- eb8390a: Inspect the method that can reach a local call after an assignment or Object.assign. Respect deferred reads, conditional writes, unused closures and aliases holding an earlier value.
- ea95da6: Allow a JSX child to read a field selected at runtime. The child tracks both the record and the current key while computed writes and method invocations retain their strict diagnostics.
- 12358db: Report unsafe repeated Object.defineProperty and Object.defineProperties setup effects even when the target is never read again. Respect existing data-property flags, explicit snapshots, and writable or configurable properties.
- 0e0e07d: Use current receiver and argument fields when selecting JSX factory branches, including nested object reads, array entries and getters.
- d7e5cdc: Read each defaulted property once per reactive evaluation, preserving observable getter behavior.
- 7384bef: Preserve the HIR dependency of read-only state used in an assignment default without reporting a stale snapshot. Continue to diagnose defaults that can observe changing state.
- dd7f5a9: Keep local calls in setup order when a later write can change the selected method or trigger a receiver setter. Stable receivers and unrelated data properties still support live updates.
- 369bc60: Accept parentheses and type-only wrappers on direct state, effect and async declarations.
- 824ef8c: Track returned values that reach the next reduce or reduceRight callback, including implicit seeds, forwarded calls and parameter defaults. This preserves reactive reads and rejects external writes without invoking a final returned function.
- b00a4f8: Follow the value that Reflect.set writes to an array through subsequent edits and consumers such as at, map and spread calls. A deleted or overwritten value no longer causes a stale snapshot warning.
- 5e4fc18: Honor explicit Reflect.get and Reflect.set receivers when checking component values. Remove deleted own slots from direct and reflective reads so inherited members become visible again.
- e27aa69: Follow selected getter bodies through Reflect.get in derived expressions, mutable snapshots and memo checks.
- ddc45c4: Follow reactive data stored in plain objects by Reflect.set, defineProperty and defineProperties. Resolve aliases, updated descriptors and explicit receivers before checking consumers.
- 2b1110e: Keep row-local values current when keyed rows are reused after immutable updates.
- 7444917: Report FICT-COMPONENT-CLASS for local JSX class bindings and member paths assigned through a TypeScript assertion. Keep ordinary function components valid.
- 40fa20e: Preserve the nullish input check of a component object parameter while keeping property defaults lazy.
- 9c0e347: Report `FICT-R006` when a reassigned `let` or `var` stores a reactive read (an assignment, loop accumulation or a synchronous callback such as `forEach`) and JSX, a `$memo`/`$effect` callback or a returned value reads it. These consumers kept a one-time setup snapshot and never updated, and a hook that returned such a local made the component crash with `is not a function`. Under the default `strictGuarantee` the build now fails closed. Setup-only reads, event handlers, `untrack` snapshots and reassigned hook or factory results are unchanged.
- 7862114: Preserve reactive hook contracts, callable state and props, destructuring and conditional returns across DOM backends. Match table layout during hydration, preserve property evaluation and spread order, resolve TypeScript namespace members and module requests correctly, and diagnose invalid JSX nesting, macro placement, derivation cycles and syntax depth.

  Resumable components now attach VNode roots to their server-rendered DOM.

- 04e7b08: Preserve repeated array elements when resolving rest parameters and reduction steps. Keep compressed endpoints only beyond the compiler’s array provenance limit.
- ba9e485: Use the documented control-flow diagnostic for returning loops that cannot be emitted as reactive conditionals.
- 204a050: Use actual argument positions for local setup writes through call, apply, Reflect.apply and bound helpers. Preserve missing arguments and avoid re-reporting a stored element at its later use.
- 377850a: Resolve CommonJS star exports by their original live binding, retaining same-origin diamonds and omitting conflicting names.
- 168126e: Use the same immutable key when creating, destructuring or omitting a computed property containing a JSX component. Honor later definitions of the same static key.
- 92b8a15: Resolve a break or continue against its enclosing loop or switch when tracking JSX writes. Ignore targets in sibling statements that have not started.
- 8c054b4: Resolve JSX values through local array edits, including removed elements and aliased receivers. Limit materialization of sparse arrays and discard old values after unknown edits.
- a8970d6: Follow component values on public static fields and inherited slots in initialization order. Distinguish static blocks and lexical this from private fields and deferred instance initializers.
- 2f28a14: Point `FICT-R005` help to `resource` from `fict/plus` when the callback that captures reactive state is async or a `then`, `catch` or `finally` continuation, such as `onMount(async () => { rows = await load() })`. Listener and timer callbacks keep the cleanup guidance.
- 56487d0: Publish resource metadata in schema 2 alongside a schema 1 asset so older consumers retain reactivity for other exports from the same library.
- a526fe3: Keep resource reads synchronized with inline and named data arguments, including resource handles imported through module re-exports. Explicit reactive getters and ordinary function-valued arguments keep their original calling conventions.

  Capture ordinary variables and getters once, including fields mixed with live props in the same request. Refresh uses the captured values.

- 8339ad5: Follow individual function and array rest slots through aliases, forwarding and destructuring. Honor rest offsets, missing defaults and multiple invocations without treating every stored function as called.
- c0f2d8d: Keep diagnostics for a JSX factory that always returns a class from an exhaustive switch even when the discriminant is unknown. Allow mixed alternatives or a break to reach the later return.
- 3be4d20: Preserve binding identity across reactive re-exports and distinguish same-origin diamonds from ambiguous stars. Publish origin-aware metadata in schema 2 alongside the compatible schema 1 asset.
- eeed42a: Evaluate tracked and ordinary fields of a resource input in object literal order, including nested fields. Refresh reuses their initialized values.
- 9cafc8f: Apply for-in and for-of writes, including destructuring, to their resolved signal setters.
- 646d127: Capture thrown component values before intervening finalizers can change the original binding. Respect an overriding throw or return inside the finalizer.
- ad8ceb1: Check component assignments and returns starting at the first matching switch clause. Preserve fallthrough, default clauses and the evaluation order of case tests.
- 8e483c6: Detect side effects in invoked memo helpers selected through conditional, logical and sequence expressions.
- 463ed3d: Check a destructured mutable snapshot against its selected input, ignoring unrelated fields and defaults on known defined values.
- f556f2d: Separate JSX component evaluation order from per-call value tracking so that each call can select its own path without walking the original syntax again.
- d0670d0: Serialize JSX boolean shorthand consistently for ARIA, data and enumerated HTML attributes.
- ae12f76: Process local Object.defineProperties writes in source order with the same builtin and property lookup as snapshot diagnostics. Keep the whole operation live when another dynamic property still needs updates.
- c432898: Account for definite overwrites when a later destructuring pattern reads a local property or array. Keep reads that happen before the overwrite subject to FICT-R006.
- e46e1c1: Keep later overwrites and intentional snapshots intact when a simple method or setter forwards a primitive to another local property. Check the active receiver, descriptor changes and method replacements, and retain effectful arguments and observable calls.
- 3ed0d40: Avoid FICT-R005 for local accessors used synchronously during setup. Preserve ordered reads and writes, and keep checking exposed accessors, deferred state writes, and returned closures.
- 4402ec5: Share definite overwrites between plain property snapshot diagnostics and setup scheduling. Deleted or replaced values no longer reappear on later renders. Preserve diagnostics when a prior descriptor could prevent a reflective write.
- dbc1fb3: Recognize a single-use chain of local aliases for a descriptor or descriptor map. Preserve conservative checks when a descriptor can be mutated through another reference.
- 9edd52d: Preserve strict memo diagnostics for shadowed builtin methods while allowing pure methods on ordinary local objects.
- e1ade18: Use the same argument rules for immediate and deferred array mutations. Keep omitted splice counts distinct from dynamic counts and preserve negative index handling.
- 18d1df8: Use the same checked rest offsets and property exclusions when a local callable is selected by a binding or an assignment pattern. Preserve holes and iterator guards.
- db33d3c: Keep alias, accessor, class and generator facts scoped consistently across ordinary functions and arrows. Save and restore each table together while retaining distinct lexical receiver behavior.
- 845319b: Use the same receiver, initializer tracking and restoration rules for class fields and accessor properties while retaining their original traversal order.
- 880d9db: Use one implementation for function declarations and methods when recording call effects, parameters, receiver identity, return values and captures.
- 6165a04: Resolve bind calls and their receiver and arguments consistently for direct functions and static or computed factory members.
- 0fa6793: Use one check for call, apply and bind targets when resolving inline functions, named callables and derived constructors.
- 44c0e98: Inspect getter returns once for definedness and truthiness and share current and historical alias lookup. Retain the distinctions between absent facts, conflicting values and unresolved getters.
- b1505db: Keep common call-site facts consistent across direct, bound, reflected and constructor calls. Preserve the distinct storage context for inline functions.
- 11a3395: Share method resolution in the compiler's array and escape checks while keeping literal-only keys and non-optional access policies distinct.
- 3c1b27d: Share hook-return member resolution for arguments and retained values. Keep selectors, discarded sequence values and function-body traversal specific to each use.
- 16136a8: Reuse completed JSON.stringify branches until another hook is invoked. Bound path expansion for repeated getters and toJSON hooks while retaining distinct calls and cycle checks.
- 7c207eb: Evaluate while and for loop entry from actual component factory inputs. Preserve for initializers but ignore body and update operations when the condition is already false.
- 6f3d186: Report stale local property reads performed through getters and invoked receiver methods. Follow receiver aliases and direct helper calls, while preserving untracked reads and inactive method values.
- 346a05a: Trace callbacks written into empty array positions by fill, including fractional and negative offsets and later edits.
- cd00963: Inspect occupied indices on closed sparse arrays when resolving JSON.stringify hooks and replacers. Preserve indexed getters and toJSON calls, and report an analysis limit if a full projection of a large open array is necessary.
- 65447e5: Preserve parameter positions through spread arguments, sparse arrays and apply calls. Follow aliases and nested literal spreads without expanding repeated arrays beyond the parameters in use.
- ff5268f: Trace snapshots stored in arrays through spread arguments and indirect calls using the selected argument positions. Account for bound values, rest parameters and local method replacement order.
- c2c8b29: Preserve source order for copies of literal state accessed exclusively through zero-argument reads. Mutable signals and function-valued state still require live reads or an explicit untracked snapshot.
- f2b48b5: Stop following negations when the same expression is encountered again. Retain conservative snapshot checks for cyclic conditions and continue to skip writes guarded by a proven false value.
- 7e6ae02: Evaluate signed numbers in JSX factory conditions. Treat both signed zeros as falsy and preserve all numeric arguments in nullish tests.
- ca2aa5a: Resolve TypeScript assertions on the left of an assignment consistently for local variables, object fields, array elements and receiver writes. This keeps later overwrites effective and restores missing FICT-R006 diagnostics for live plain snapshots.
- ab2823d: Diagnose reactive values stored by setup helpers at the actual invocation, including defaults, nested calls, and iteration counts. Ignore unreachable calls, unused arguments and parameters overwritten before use.
- 922ad73: Track property accessors as JSX dependencies so getters on objects and class instances can update VNode output.
- 2850519: Track sparse writes, deletion and truncation of local arrays used to select JSX components. Preserve holes when an array is extended and isolate uncalled writes.
- 81cdc06: Resolve direct synchronous call results using their actual arguments and receiver. Give each fresh allocation its own member identity while preserving aliases of returned inputs and immutable captures.
- 84a3c75: Preserve reactive reads through hook and namespace aliases, synchronous array callbacks, and named resource inputs. Keyed component rows now receive their current props after replacement or reordering. Lists with a custom `map` retain their own implementation.

  Keep default-export metadata consistent with the value a module exports. CommonJS output now preserves cyclic star exports, explicit `__esModule` exports, default declaration names and module-level `arguments` lookup. Server-rendered SVG titles and styles retain their text and child nodes through hydration.

- 89848f3: Track inferred resource fields independently in custom hooks. Refreshing a request or changing a reactive sibling preserves values read from ordinary hook arguments.
- b1ba236: Track implicit arguments captured from a component in VNode children and property expressions.
- 012f354: Update explicit component props that depend on a keyed row’s index when the row moves.
- 47a96ef: Lower conditional returns driven by synchronous local predicates and getters. Diagnose predicates whose effects cannot be replayed safely.
- 3471d73: Preserve target identity and source order when selecting components from Object.assign, freeze, seal and preventExtensions. Skip shadowed and replaced builtins.
- 45c09fe: Evaluate instance field initializers and constructors at each local construction site. Keep distinct receivers separate and respect base initialization, overrides and explicit replacement objects.
- 9e90754: Keep derived values and branch tests reactive when a synchronous callback reads state. Callbacks passed to `find`, `findLast`, `sort`, `toSorted`, `flatMap`, `forEach`, `Array.from`, string `replace` and similar hosts are followed, and so are captured derived values, `$memo` results, stores and hook results. When the compiler cannot follow a callback, it now treats every reactive binding the callback reads as a dependency instead of freezing the value at its first render.
- bdaffa6: Detect repeated setup mutations in conditional rendering through reducer accumulators, synchronous mapping callbacks, and directly invoked local functions.
- 803a82e: Reject conditional branches that repeatedly mutate setup objects through fresh array elements, local method references, or synchronous apply calls.
- eff089a: Report nested writes through a synchronous local getter that returns captured shallow state, while allowing writes to newly allocated return containers.
- 187a44e: Detect nested writes to shallow state returned through destructured locals and intermediate getter results. Preserve writes to fresh containers, including objects created by rest destructuring.
- 0c5858c: Track state captured by synchronous array callbacks, local functions, and object accessors when their result initializes a derived value.
- acebdbb: Recognize standard array callback ownership on typed props, destructured parameters, and local type aliases. The Vite integration resolves imported generic prop and resource result types with the consumer's installed TypeScript project.

  Recheck type-only receiver declarations during Vite development and watch builds.

- b33fa92: Collect callable definitions and returned generator bodies through the same return traversal. Preserve distinct source sets for a returned value and a returned call result.
- be98ccf: Keep local property reads valid when the only reactive write lies behind an unreachable branch. Check constant guards and decisive synchronous callback inputs without assuming a predicate returns on every path.
- fd9488a: Exclude unreachable default expressions from binding dependencies so that a local initialized with a literal remains writable.
- f2a79d6: Do not report memo writes or mutable snapshot reads from callbacks that a known local array cannot invoke. Distinguish holes, undefined sort inputs and implicit reduction seeds, and keep checking the receiver and argument expressions.
- 7dad1bb: Lower TypeScript assertion wrappers on simple signal assignment, compound assignment and update targets.
- a72fa57: Trace the receiver of a nested method or getter through array and object replacements, including captured aliases, reflection, and copies.
- 5b6e2e0: Detect invalid HTML nesting through local JSX values and locally defined row callbacks before hydration.
- 8a4bc06: Report parser-changing HTML nesting through statically known JSX object and array destructuring, including renamed and nested bindings.
- 6ab3d1c: Detect parser-changing HTML nesting when rendered JSX comes from a statically known object property or array index.
- c93dfdd: Diagnose dynamic table rows inside fragments and invalid HTML nesting in rendered JSX branches before SSR hydration.
- ebe66fa: Validate projected reads of directly returned hook accessors against the original place and apply the accessor before its members.

## 0.36.0

### Minor Changes

- fix

## 0.35.0

### Minor Changes

- fix

## 0.34.0

### Minor Changes

- Reduce compilation overhead by reusing parsed programs and semantic information within each
  request, and retaining analysis results when an optimizer pass makes no changes.
- Improve compilation scalability for alias-heavy and multi-component modules with worklist
  propagation, shared alias invalidation sets, and indexed alias and reactive-region lookups.

### Patch Changes

- Preserve call receivers, indirect `eval`, and anonymous function and class names when
  simplifying logical and conditional expressions.
- Retain observable exceptions and allocation identity in `use pure` scopes, including
  uninitialized bindings, BigInt and Symbol coercion, and standard built-in calls.
- Respect variable redeclarations and independent `switch` case entry points during pure
  optimization, and skip these optimizations in files containing direct `eval` or `with`.
- Preserve anonymous function and class name inference in reactive assignments and destructuring
  defaults, including class static initialization. Keep short-circuit `await` and `yield`
  expressions in their original async or generator scope.
- Preserve unchanged native-addon files during local preparation and package assembly, avoiding
  unnecessary file replacement and repeated macOS code-signing validation.

## 0.33.0

### Minor Changes

- Register Preview resume functions under module-qualified component identities so components
  that share a bundled resume export cannot resume through another source module's function.
- Preserve keyed-list lowering for block-bodied `.map()` callbacks whose keys do not depend on
  unrelated callback-local declarations, avoiding duplicate client rows after SSR.
- Diagnose every automatically selected Preview handler that must remain eager, and fail closed
  under `strictGuarantee` when the resulting control would otherwise remain inert.
- Harden compiler review and replay evidence so corpus blessing is explicit and release
  provenance remains bound to the reviewed source revision.

## 0.32.0

### Minor Changes

- Implement the non-default Rust compiler modes for development metadata, eager conditionals,
  uncached getters, full optimization, and retained derived memos.
- Add bounded native `RequestLimits` for source and request bytes, source maps, metadata,
  AST/scopes/symbols, HIR, diagnostics, and serialized output. Limits are validated before and
  throughout the pipeline and cannot exceed the compiler's hard ceilings.
- Return structured native internal-error context with an incident ID, pipeline stage, compiler
  build and source revision, request fingerprint, source hash, panic category, and optional
  backtrace hash from every N-API entrypoint.
- 8d78aa9: Add `useContextAccessor` and keep Provider value updates fine-grained without
  silently freezing existing `useContext` consumers. Accessor/effect consumers
  retain descendant state and DOM identity, while setup-time snapshots keep their
  legacy update behavior through compatibility replay.

### Patch Changes

- Drive strict-guarantee enforcement from the diagnostic registry and guarantee class so
  fallback or unsupported diagnostics, including `FICT-R004`, cannot be suppressed or
  downgraded in strict compilation or analysis.
- Remove the unsound double-negation optimization and preserve JavaScript `ToNumeric`
  coercion, exceptions, types, and observable object conversion in full optimization mode.
- Strengthen HIR/CFG effect and storage-provenance analysis across closures, destructuring,
  descriptors, accessors, classes, arrays, object mutations, built-ins, and control-flow joins;
  fail closed when safe reactive ownership cannot be established.
- Certify every native binary with a revision-bound SPDX SBOM plus signed binary and tarball
  attestations before release publication.
- Publish a machine-readable manifest scoped to certified behavior-variant options, and reject
  native binaries whose capability digest or package version does not match the JavaScript facade.
- Bind release certification to the exact package version, tag revision, native build, and frozen
  Babel 0.28 compatibility corpus, including replay through clean-installed release tarballs.
- Preserve effective unambiguous module kinds, partial metadata states, awaited JSX bindings, and
  function-valued state call semantics across the Rust compiler pipeline.
- Infer source language and CommonJS mode from a recognized physical filename extension before a
  query or fragment suffix, while preserving literal `?` and `#` path segments without extensions.
- Reject indexed source-map `sections` until the host flattens them to a standard non-indexed v3
  map, and state the reviewed-sample boundary of Babel/Rust source-map evidence.
- Reject malformed or over-depth module metadata consistently in JavaScript graph hosts and the
  Rust compiler.
- Validate package names, subpaths, export keys, URI schemes, and encoded path boundaries before
  resolving graph metadata, while keeping non-file schemes opaque to filesystem resolution.
- Require standard decorators to be lowered by a target-compatible transform before native Fict
  compilation; raw decorator syntax fails closed.
- Normalize multiline authored JSX text using standard JSX whitespace rules. Use expression
  strings when exact whitespace is required, including inside `<pre>`.

## 0.31.0

### Breaking Changes

- Remove the legacy TypeScript/Babel compiler stack and make the Rust native compiler mandatory.
  - `@fictjs/compiler` now exposes only the Rust request API; `./legacy` and `createFictPlugin` are removed.
  - `@fictjs/vite-plugin` no longer accepts legacy or shadow backend selection and always uses the native compiler.
  - `@fictjs/webpack-plugin` no longer provides the Babel preset/legacy loader path and requires the native compiler.
  - `@fictjs/babel-preset` is retired; `0.30.1` remains the final legacy-compatible release and rollback target.

  Follow `docs/migration-guide.md` before upgrading. Native compiler installation failures now fail closed instead of falling back to Babel.

## 0.30.1

## 0.30.0

### Minor Changes

- 901347c: Complete the first stable Rust-default compatibility window with immutable
  publication and real-consumer evidence while retaining whole-build legacy
  rollback.

## 0.29.0

### Minor Changes

- 192cf64: Add synchronous and worker-pool native transform methods with structured
  malformed-input, parser, and contained-panic results.
- 192cf64: Expose the structured diagnostic types used by the native compiler protocol,
  including source spans, secondary labels, remediation, and guarantee classes.
- 192cf64: Add the serializable module metadata snapshot types for native compilation,
  including explicit resolved, opaque, missing, and incomplete-cycle states.
- 192cf64: Add the experimental `@fictjs/compiler/native` loader for fail-closed selection
  and validation of the Rust compiler platform package.
- 192cf64: Add serializable native TypeScript compatibility options for namespaces, type
  imports, enum optimization, class fields, and module-extension rewriting.
- 192cf64: Expose the native compiler build ID through the platform binding so caches,
  shadow comparisons, and whole-build rollback can reject mixed artifacts.
- c8ab75e: Make the OXC/Rust compiler the package-root and Vite default for the 0.29.0
  compatibility release while retaining explicit whole-build legacy rollback.
- 192cf64: Add the Babel-free `@fictjs/compiler/graph-host` entrypoint for bundler-owned
  module metadata resolution and persistence.
- 192cf64: Expose lazy `transform`, `scan`, and `analyze` request functions from
  `@fictjs/compiler/native`, backed by one validated OXC/Rust compiler binding
  with no per-file legacy fallback.
- 192cf64: Add the explicit `@fictjs/compiler/legacy` compatibility entrypoint and migrate
  the Babel preset and Vite rollback path to it ahead of the Rust-default package
  root transition.
- 192cf64: Add the serializable native `CompileRequest` and `CompileResult` protocol types,
  including source maps, compiler options, artifacts, explanations, and stats.

### Patch Changes

- 192cf64: Expose the Git revision embedded in controlled native compiler builds and bind
  Rust rollout evidence to that exact revision before a candidate can be sealed.
- 192cf64: Run complete native release certification for manual and tag workflows, retain
  its machine-readable artifact, and require it before npm publication.
- 192cf64: Return an explicit `null` native compiler revision for uncontrolled local builds
  so the JavaScript loader accepts the documented local N-API metadata contract.
- 192cf64: Require Rust-default approval to bind an intact 8-target by 2-Node native
  certification to the exact consecutive rollout candidate source and build.
- 192cf64: Bind the complete native runtime evidence matrix to the exact eight platform
  bundles that the release job will publish.
- 192cf64: Align the OXC runtime helper package with the exact OXC release compiled into
  the native compiler, and fail release validation if the Rust and npm versions
  drift again.
- 192cf64: Block native compiler publication unless the complete 8-target by 2-Node
  runtime matrix certifies one source revision, compiler build, package version,
  and per-target bundle.

## 0.28.0

### Breaking Changes

- **Preview resumability:** runtime-source detection now recognizes
  `fict/experimental/loader` and `@fictjs/runtime/experimental/loader` instead
  of the former `/loader` subpaths. Update loader imports before compiling
  resumable applications with 0.28.

### Minor Changes

- Mark `resumable`, `autoExtractHandlers`, and `autoExtractThreshold` as
  experimental compiler options. Their generated ABI remains outside the Core
  1.0 compatibility promise; supported non-resumable code generation keeps its
  existing defaults.

## 0.27.0

### Minor Changes

- Lower TypeScript before Fict analysis and support TypeScript enums,
  namespaces, supported declare fields, TypeScript-only tooling inputs, and
  CommonJS top-level returns. Reactive namespace exports retain their metadata
  and runtime behavior across files.
- Preserve namespace semantics through polymorphic and render-only JSX,
  deferred branches, SVG/MathML/HTML transitions, and implicit table
  colgroups. Qualified `xlink:`/`xml:` names and custom-event casing now
  survive both static and dynamic code generation.
- Keep JSX-valued component props and children as VNodes until the receiving
  component materializes them, so provider, router, Suspense, and boundary
  ownership is established before nested consumers execute.
- Mark the built-in ErrorBoundary and Suspense reset getters as reactive
  without changing ordinary callback-prop tracking.
- Harden cross-module metadata generation and caching around missing files,
  namespace wrappers, importer-first builds, disk markers, and package-facade
  boundaries.
- Publish condition-specific CommonJS declarations so Node16/NodeNext
  TypeScript consumers resolve the compiler through generated `.d.cts`
  output.

## 0.26.0

### Minor Changes

- Publish the compiler with the 0.26 release train.
  - No compiler transform, diagnostic, or public API behavior changed in this
    release.

## 0.25.0

### Minor Changes

- Fix compiler codegen state isolation and hook return accessor preservation.
  - Function-level codegen context is now restored consistently across pure
    function early exits, preventing hook/component/props/resumable state from
    leaking into later lowered functions.
  - Hook return accessor preservation now stops at nested function boundaries,
    so helper functions inside hooks keep explicit signal reads such as
    `return count()` while top-level hook returns still expose accessors.
  - Compiler maintenance guardrails now cover complexity budgets, diagnostic
    docs coverage, strict-default smoke tests, HIR output budgets, and warning
    channel documentation more reliably.

## 0.24.0

### Minor Changes

- Publish the compiler with the 0.24 release train.
  - No compiler transform, diagnostic, or public API behavior changed in this
    release.

## 0.23.0

### Minor Changes

- Migrate the compiler build from `tsup` to `tsdown` while preserving the
  published CJS/ESM entrypoints, declaration files, and sourcemaps.
  - Babel runtime dependencies remain externalized where consumers provide them,
    while required helper packages stay bundled into the compiler output.
  - Cache fingerprint coverage now follows the source-mapped artifact that
    tsdown loads during local verification.

## 0.22.0

### Minor Changes

- df4ed26: Harden strict compiler semantics after the release verification gate.
  - Compiler cache fingerprints now reflect current source artifacts more
    reliably, including source-mode and unreadable-artifact cases.
  - Supported `try`/`catch`, switch, loop, branch, and story-block lowering paths
    preserve reactive behavior more consistently; unsupported static loop
    fallbacks now produce diagnostics instead of silently losing reactivity.
  - Region memoization keeps side effects, local object mutations, closure
    mutations, member writes, and branch-local values ordered conservatively.
  - Hook return analysis rejects inconsistent accessor shapes, opaque branches,
    alias conflicts, and escaped hook accessors before codegen can emit unstable
    output.
  - JSX, portal, spread, optional-call, array-callback, and dependency-shape
    analysis now covers more strict-mode edge cases with targeted diagnostics.

## 0.21.0

### Minor Changes

- Keep clean-build compiler type imports stable and expand conformance and release verification coverage for strict guarantee behavior.

## 0.20.0

### Minor Changes

- Add package metadata ABI handling, reactive callback escape analysis, and source minimizer/explain artifacts for cleaner diagnostics.

## 0.19.0

### Minor Changes

- Add published package metadata support and harden compiler cache fingerprinting for remapped artifacts and package declarations.

## 0.18.0

### Minor Changes

- Improve compiler diagnostics so strict defaults, fallback analysis, diagnostic codes, and source locations stay consistent across direct compiler errors and tooling consumers.
- Add new validation warnings for nested hook and state placement, inline JSX function props, native element spreads, index-based list keys, and memo constants without reactive dependencies.

## 0.17.1

### Patch Changes

- Fix standard `fict` app installs so compiler-generated helpers resolve through `fict/internal` and `fict/loader` instead of requiring a separate top-level `@fictjs/runtime` install. This also adds the new `fict/internal`, `fict/internal/list`, and `fict/loader` bridge entrypoints and updates docs/examples to use the main `fict` package consistently.

## 0.17.0

### Minor Changes

- Register resumable handlers with module QRLs and preserve looped resumable handlers through structurized control flow.

## 0.16.0

### Minor Changes

- Validate keys across map branches, optional maps, ternaries, sequence expressions, and expose tooling analysis APIs.

## 0.15.0

### Minor Changes

- Unify expression dependency walking, support intrinsic spread and function-valued spread semantics, and clear fused patch groups safely.

## 0.14.0

### Minor Changes

- Keep logical branch and dependency-key regressions covered, and remove lint-only dead assignments from analysis passes.

## 0.13.0

### Minor Changes

- Publish compiler output used by the new MCP diagnostics and autofixer workflows.

## 0.12.0

### Minor Changes

- Avoid false R002 diagnostics for core callback-host APIs under strict guarantee defaults.

## 0.11.0

### Minor Changes

- Detect conditional hook and effect calls in logical short-circuit expressions and normalize dependency keys with SSA naming.

## 0.10.0

### Minor Changes

- Preserve delegated and resumable event semantics, keyed-list aliases, resumable captures, and tracked state write return values.

## 0.9.0

### Minor Changes

- Add strict reactivity and strict guarantee modes, and widen branch fallback detection for IIFEs, store reads, and destructuring.

## 0.8.0

### Minor Changes

- Harden HIR fuzz invariants and alias diagnostics.

## 0.7.0

### Minor Changes

- Fix alias reassignment, cache module metadata, warn on reactive control-flow reexecution, and split codegen helpers.

## 0.6.0

### Minor Changes

- Make try/switch return branches reactive, harden control-flow lowering, support object methods/accessors in HIR, and improve Babel compatibility.

## 0.5.2

### Patch Changes

- Publish compiler with the SSR streaming release; no compiler behavior changed in this patch.

## 0.5.1

### Patch Changes

- Publish compiler with the Fict cleanup and router type patch; no compiler behavior changed in this patch.

## 0.5.0

### Minor Changes

- Publish compiler with the SSR, router, and testing-library release train; no compiler behavior changed in this release.

## 0.4.0

### Minor Changes

- Refresh compiler package metadata for release packaging.

## 0.3.0

### Minor Changes

- Restrict delegated event extraction to simple function calls and support cross-module metadata consumed by Vite.

## 0.2.3

### Patch Changes

- Add cross-module reactive metadata and enhanced dynamic key narrowing.

## 0.2.2

### Patch Changes

- Add key narrowing, RegExp/BigInt/dynamic import/import.meta support, destructuring assignments, and signal setter fixes.

## 0.2.1

### Patch Changes

- Add the HIR optimizer with DCE/CSE/constant propagation and support `@fictReturn` annotations.

## 0.2.0

### Minor Changes

- Fix selector hoisting and compiler/runtime integration, with sourcemap and e2e coverage.

## 0.1.0

### Minor Changes

- Publish compiler with lifecycle/runtime integration fixes from initial e2e hardening.

## 0.0.15

### Patch Changes

- Fix compiler props APIs.

## 0.0.14

### Patch Changes

- Fix `$state` handling during the API refactor.

## 0.0.13

### Patch Changes

- Fix SSA and deep destructuring transforms and remove public list-container helper dependencies.

## 0.0.12

### Patch Changes

- Publish compiler with the runtime ESM/disposal release; no compiler behavior changed in this patch.

## 0.0.11

### Patch Changes

- Fix event handler call lowering.

## 0.0.10

### Patch Changes

- Remove stray compiler logging and keep early performance fixes aligned.

## 0.0.9

### Patch Changes

- Publish compiler with sourcemap, host root, SVG, and list rendering fixes.

## 0.0.8

### Patch Changes

- Fix reactivity semantics, `$state` and hooks rules, and `$store` auto-memo output.

## 0.0.7

### Patch Changes

- Fix compiler package configuration.

## 0.0.6

### Patch Changes

- Align compiler package version metadata.

## 0.0.5

### Patch Changes

- Fix compiler hoisted-function handling.

## 0.0.4

### Patch Changes

- Fix runtime event handler behavior.
- Fix compiler accessor handling.
