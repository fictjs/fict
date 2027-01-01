# @fictjs/runtime

## 0.40.1

### Patch Changes

- Ship alongside the Fict 0.40.1 development server fix. Applications using pre-bundled hooks need the updated Vite plugin. Signal and memo APIs are unchanged.

## 0.40.0

### Minor Changes

- Pair the 0.40 runtime with the matching compiler to drop unused rendering code for verified HTML templates. Keyed lists can swap single-node rows without rebuilding the entire node order.

### Patch Changes

- 8b65f3f: Prevent a queued list start from recreating rows after the initial flush throws. Disposing a failed render now releases its list inputs and markers even when setup never reached the normal cleanup registration. Explicit retries stay available while the owner lives.
- 55d0313: Reduce the work required to locate bindings in client-rendered templates. Ordinary row elements skip redundant DOM property reads and client-only applications skip hydration probes.
- 7f13ec4: Let template-only client bundles omit the general VNode prop descriptor and key handling. Components still share their setup, hydration and cleanup paths.
- 88babae: Stop reordering a keyed list when a DOM callback disposes it during a move, including focused inputs and rows with multiple nodes. A failed move in a live list still triggers rollback.
- 7651df9: Finish removing obsolete VNode ranges if a cleanup or DOM callback disposes the owner during an update. Preserve siblings that a callback moved to another parent and skip pending mounts.
- 764db6b: Mount known chains of unkeyed components through the template renderer. Each component keeps its own setup, live props, hydration boundary and cleanup.
- f9fc24c: Let client builds that only traverse fresh template clones omit the nested server slot repair walk.
- 1c5e86a: Share the indexed event cleanup path with inline delegated functions. Their invokers retain the original event, receiver and error boundary.
- 05ac943: Keep duplicate key identities on their live rows. Reorders that encounter a duplicate look up previous occurrences in order, so lists no longer need to maintain a second index through failures and removals.
- 8aa2ed9: Keep dynamic reconciliation out of client templates with literal inputs. Follow moved insertion markers and retain the component factory when a server slot needs a replacement marker.
- 58873df: Report a DevTools compatibility error against the observer that threw it. Read each asynchronous hook result's `then` property only once.
- 70b0cb3: Load async dependency tracking and suspension cleanup only from the features that use them. Synchronous memo bundles can omit both paths. A first untracked read still forwards rejections to its active error scope.
- c3b2ffd: Add an internal binding for scalar JSX children. A fresh text node keeps its marker and owner without loading keyed reconciliation or move handling. Hydration still claims the server range.
- 514cf85: Claim a single server text node for compiled scalar children. Strict hydration and repair use the existing range checks without loading dynamic child reconciliation in older client bundlers.
- 7ecf606: Recover a missing template marker for scalar JSX text. Keep the new marker and the text under the same owner and roll back both when setup fails.
- 8118cc0: Share the DOM and hydration path for reactive roots, arrays and fragments. Reactive roots retain the same owned child binding.

## 0.39.0

### Breaking Changes

- The 0.39 compiler emits new helpers for post-mount `$effect` callbacks. Install the matching runtime before deploying rebuilt components. An effect that changes its own dependency can run again. Guard writes that would repeat indefinitely.
- Allow `null` in ref callbacks and use the element's targeted event type when forwarding a handler. An async producer's return type must be valid for the next run's previous value.
- Refresh server HTML and client bundles together. Hydration now uses additional comment boundaries for fragments and failed fallbacks. Resumability remains a Preview feature.

### Minor Changes

- a2d5efa: Always run an effect again after it writes state that it has read. Before, the second run was lost when anything read the new value before the first run ended, so a `console.log(status)` after `status = 'ready'` changed what the effect did. Signal reads after a write that a nested effect depends on are tracked now, too.

  An effect that writes a value and then uses it does its work twice now. Return after the write to leave the work to the second run. An effect that changes the state in every run, like `count = count + 1; log(count)`, is now stopped by cycle protection.

- 246d70e: Run `$effect` after the DOM. The first run now starts when the component's DOM is mounted and its refs are set, in one order with `onMount`. After a change, the effect runs again once the DOM shows that change. Before, the first run was part of setup. Refs were empty then, so an effect that starts with `if (!ref.current) return` subscribed to nothing and never ran again.

  What changes for existing code:
  - State that the first run writes is not part of the first DOM or of synchronously rendered server HTML. It appears right after the mount. Compute such values during setup.
  - An effect reads the last value that setup gave to a plain local, not the value at the place of the effect.
  - Effects of suspended content start when the content is shown.
  - `createEffect`, and setup statements that read state such as `console.log(count)`, still run at once.

  The compiler calls two new runtime helpers, `__fictUsePostEffect` and `createPostEffect`, so update `fict`, `@fictjs/runtime` and the compiler together. Packages that an older compiler built keep running with their old timing.

  `FICT-R005` now also reports an error when an `$effect` reads state only after it found the element of a `ref`, and state decides whether that element is rendered. Read the condition first: `if (!open || !panel.current) return`. For `createEffect`, which runs before the elements exist, it reports every such ref of the component.

- 3f040f1: Correct the public types that rejected documented code under `tsc --strict`.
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

### Patch Changes

- fae2343: Keep early returns live wherever their condition comes from. The documented `const user = users.read(id); if (user.loading) return <p>Loading…</p>` failed with `FICT-R006` under the default `strictGuarantee`, and stayed at its first branch in opt-out builds. The same happened with a `$store` that the component creates and with a store or request that a hook returns, whole, in an object or in an array, also from another module. A `return` that chooses, as in `if (loading) return <Spinner />; return error ? <Failure /> : <Page />`, is supported too; it was reported, and opt-out builds kept the first choice or failed with `FICT-OXC-EMIT-CONDITIONAL-RETURN`.

  Do not evaluate a memo again when the only view that reads it renders again. A component that branches on the state of a `query` sent its failed request over and over, and never showed the error.

  Report `FICT-R006` in more places where setup keeps the first value of a hook result:
  - `const busy = usePosts().loading` takes a member of a store or request, which the hook creates, in the expression that calls the hook. Write `const posts = usePosts()` first.
  - A getter or function of a hook result that setup calls, as in `const total = cart.total()`, when the hook itself reads the state during its setup.
  - `let`, element and field writes with a value that is destructured from a hook result (`const { total } = useCart(); let next = 0; next = total + 1`).

  Fix the internal error `FICT-HIR-RUNTIME-BINDING` for a hook that returns a `$store` of its module when nothing in the file writes this store.

- a76f601: Require the results of `$async` and `createAsyncMemo` to be valid inputs to the next run. TypeScript now rejects a producer that expects a string in `context.previous` but returns a number.
- 5add539: Keep the value an effect read when it writes to its own dependency and another reader commits the change. Cleanup sees a later value only if the effect tracked it again.
- 261d492: Allow an effect cleanup to read a lazy memo for the first time during unmount, even when the memo was declared after the effect and no `onDestroy` callback was registered.
- 7858e87: Select CommonJS declarations for `require` and ESM declarations for `import` across all typed entry points, including the automatic JSX runtimes. This fixes TypeScript errors in CommonJS projects using Node16 or Node18 module resolution.
- 6a2cffc: Isolate eager hydration claims (`hydration-claims.ts`, `hydrate.ts`), SSR marker/form-property reflection (`resumable-host.ts`), and async transition lease tracking (`transition-scope.ts`) behind install-on-use hooks so CSR-only bundles drop unused hydration, SSR, and transition machinery across both Rollup and Rolldown, and deduplicate shared DOM prop/boundary/list/resource runtime paths.
- 9e32d51: Export the documented `StyleValue`, `CSSStyleObject` and `ClassObject` types from `fict` and `@fictjs/runtime` so applications can type reusable style and class objects.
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

- 3c4d127: Keep the previous subscription values for effects waiting behind urgent updates or a thrown error. Their cleanups now see the values they opened, including when disposal happens before the queue resumes.
- 598b731: Type `onCommand` on JSX elements so handlers can read the command, its source and the target element when using a button with `commandFor`. The declarations also work with TypeScript 5.9.
- 40a6144: Keep a request that JSX reads directly until its expression has the next value. `<h1>{users.read(id).data?.name}</h1>` showed the first user for good. With `cache: { mode: 'none' }`, such a text or list never showed its data, and inside `Suspense` it sent the request without end. What the expression had created, here the view of the request, ended as soon as it returned a text or a list.

  This covers everything that an expression creates while it computes its value, such as `createMemo`, `createEffect` and `onCleanup`. The next evaluation starts before the last one ends, so a request that both of them read is not repeated.

- 1bf9f44: Let the cleanup of an effect read what its last run saw. When one change ran an effect twice, every cleanup got the values from before the change, so `$effect(() => { join(room); return () => leave(room) })` could leave the wrong room. When the change also removed the component, the cleanup got the new values: closing `{selected && <Detail item={selected} />}` threw "Cannot read properties of null" in a cleanup that reads `item.id`.
- 569ac42: Keep JSX that setup stores in a constant when the page shows it again. It disappeared, or stayed on the page, in these cases:
  - Two branches share it. In `const header = <h1>Title</h1>; if (loading) return <main>{header}<Spinner /></main>; return <main>{header}<Page /></main>` the header was missing after the first switch.
  - A fragment is next to a value that changes, as in `const title = <>Hello <b>you</b></>; return <Card>{title}{count}</Card>`.
  - A condition hides a fragment that got new content after its insertion. The new nodes stayed on the page.

  A stored value is still one piece of DOM: it is at the place that inserted it last, and its bindings keep updating it while no place shows it.

- ad12e79: Keep destructured rest props in sync when a JSX spread adds or drops keys or changes which source supplies a prop. Forwarding the rest continues to omit the destructured keys, including in server snapshots.
- 8994585: Update DOM bindings between client mount effects. If the first effect shows a conditional element, the next effect can use its ref immediately. Synchronous server HTML still reflects setup values.
- 48042d7: Move and remove the nodes that a list row has now. A row component whose root changes, for example with `if (user.loading) return <Spinner />`, a condition, a list or a context value, kept the nodes of its first render in the list. When the list then changed its order, the old nodes came back to the page and the current ones stayed at their old place.
- f5d019a: Render a reactive `dangerouslySetInnerHTML` also where JSX runs without a DOM template, for example with `fineGrainedDom: false` or beside an element whose attributes a later spread can replace. `<div dangerouslySetInnerHTML={{ __html: open ? html : '' }} />` stayed empty there.
- 77adac6: Let the cleanup of an effect read a prop or a derived value that nothing read before. `$effect(() => { …; return () => onLeave(id) })` got `undefined` for both props when the effect ran again, and threw "onLeave is not a function".
- dcdfc7f: Let `onDestroy` read a prop or a derived value that nothing read before. `function Row({ id }) { onDestroy(() => release(id)); … }` threw "Cannot read a memo disposed before its first successful evaluation" when the component unmounted.
- Track reactive reset keys for ErrorBoundary and Suspense. Preserve independent `classList` tokens and write SVG and MathML content through DOM properties. Avoid a descriptor map for ordinary props and release temporary child VNodes while reactive attributes remain mounted.
- 2419e42: Rebuild server content that does not fit its JSX. A page showed `[object Object]`, lost or repeated content, or stopped with an error when the browser had moved nodes while parsing the server's HTML: `<table><Row /></table>` gets a `<tbody>`, and `<p><List /></p>` ends before the list. HTML without comments, for example from a proxy that minifies it, had the same effect. Some of these cases were not reported either.

  Such an element is now rendered anew, and `onHydrationIssue` reports it. With `strictHydration: true`, hydration throws.

- 8ed3f19: Render dynamic content behind text with `&`, `<` or `>` in the right place on the server. `<p>Q&A {name}</p>` became `<p>QAlice&A </p>` in the HTML of `renderToString` and of streams, and the browser kept that order after hydration. The server's DOM splits text at entities, but the compiled code counted it as one node.
- 0f030af: Update every component that reads a context during setup. `const theme = useContext(Theme)` kept its first value when the component was in a list row, in a condition inside an element (`<div>{open && <Panel />}</div>`), in the children that a provider component puts into an element, or created through a variable (`<Is />`). The Provider renders its children again for these components now, as it did for all others. That creates their DOM nodes and state anew, so use `useContextAccessor()` or a `$store` for a value that changes often.

  Keep what setup takes from `useContextAccessor()` live. After `const theme = useContextAccessor(Theme)`, a component kept the first value of `const { color } = theme()`, `const color = theme().color` and `const label = () => theme().name; const text = label()`. The text `{useContextAccessor(Theme)()}` did not update either. The same holds for accessors that a hook creates in its `return` or takes from another hook, as in `const useTheme = () => useContextAccessor(Theme)`. `if (!theme()) return null` is accepted for the accessor of a custom hook and for `createMemo`.

  Report `FICT-R006` when setup keeps what a function or getter of a context value answered, as in `const total = cart.total()`, or a member of a `$store` that is the value. State that only such a function reads does not change the value, so the result stayed at its first value. Call the function in JSX or `$memo`. The Provider or the default value has to be in the same file, and a value that changes together with that state is accepted. The same report now covers functions that a hook takes from another hook, `useCart() ?? empty`, and an accessor that setup creates and reads in one step (`useContextAccessor(Theme)().color`). It checks hooks that are one expression, such as `const useBeta = () => useContext(Flags).beta`, and computed members, too. A hook that returns `theme()` instead of `theme` reports `FICT-H002`.

  Accept `useContext` from `fict/advanced` after an early return and in `$memo` and `$effect`, as from `fict`.

## 0.38.0

### Minor Changes

- fix

## 0.37.0

### Breaking Changes

- Install the 0.37 versions of `fict`, SSR and Router with this runtime when using those packages. SSR and Router now rely on the application to supply a compatible shared runtime.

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

- b24b8aa: Render reactive text children in HTML text-only elements without inserting comment anchors, including during SSR and hydration.
- ffcd963: Cancel a pending ref when the previous ref unmounts its owner. Release callback and object refs exactly once when attaching them triggers unmount.
- 2453a81: Read a returned thenable’s `then` method once in `useTransition` so a one-shot getter cannot cause pending state to clear before the asynchronous work finishes.
- 52ea1a3: Claim server-rendered children owned by textarea values, textContent or HTML properties during strict VNode hydration.
- 42ffa65: Clear missing form values on reused elements and during hydration so empty fields never submit the text “undefined” or select a matching option by mistake.
- 138e6b6: Apply `prop:style` through the same style binding as `style`, including CSS custom properties, numeric units and removal of deleted keys from reused objects.
- 4df969b: Keep keyed rows for nested lists whose row values are plain arrays, so immutable outer row updates preserve the inner DOM and its input state. A row value with its own `map` still renders through that method.
- a441683: Release pending portal content when rendering, clearing previous content or inserting a custom element synchronously stops the portal or its owner. Abandoned content no longer runs refs or mount callbacks.
- 99114a8: Preserve live children and textarea form values when a retained element switches between children, ordinary properties and explicit `prop:` content properties.
- 57830ff: Accept the first successful memo result after suspension without calling the equality comparator with a missing previous value.
- 64dea92: Keep a textarea’s submitted value in sync across repeated transitions from `value` to defaults and children. Preserve controlled empty strings and stop following defaults once the user edits the field.
- 5972192: Preserve server DOM and pre-hydration input when a component prepares JSX children or mapped rows before rendering their parent.
- a23f349: Hydrating an empty insert that follows static text, such as `<p>Hello {name}</p>` with a nullish, boolean or empty `name`, no longer reports an extra server-rendered node or throws under `strictHydration`.
- 42457d9: Initialize select defaults as option default selections so uncontrolled choices and form resets work after the options mount.
- 84d8f13: Update internal store readers when deletion or truncation reveals an inherited value. Run inherited getters only when the property is read.
- 287317f: Use HTML option text as the implicit value when server rendering selects, including whitespace normalization.
- 176ba3e: Run `onMount` callbacks inside `createAsyncEffect` after a successful commit mounts. Preserve the current work while data is pending and cancel unmounted callbacks on disposal.
- f614dec: Preserve HTML attribute removal and boolean semantics across development and production renders, retained VNodes and spreads. Bind form and list associations without assigning to read-only DOM properties.
- 77af085: Reflect JSX `httpEquiv` and `acceptCharset` using their standard HTML attribute names.
- c42eace: Keep existing DOM nodes in their original container when a portal replacement is cancelled or a previous cleanup throws before insertion.
- d2c075d: Cancel pending portal refs and mount callbacks when the parent scope stops during the initial attachment.
- 5b7dbed: Preserve server DOM and pre-hydration form input when JSX is queued in local arrays or prepared by a render helper from another module. Keep factory evaluation synchronous and preserve imperative DOM reads.
- cc736e2: Keep ordered keyed rows attached during reorders so moving a few rows preserves custom element state in the others.
- 4c6d6cd: Notify subscribers when an async memo is disposed even if its cleanup throws. Keep the original cleanup error visible to the caller.
- f0c27a6: Keep textarea display and form submission in sync when switching from a controlled value to child text or a new default. Preserve later user edits when the default changes.
- b83ff6e: Restore child content and its reactive updates when a reused element switches back from textContent, innerHTML or dangerouslySetInnerHTML. Dispose the previous child bindings when ownership changes.
- 83935c0: Keep internal store readers subscribed after a getter throws so replacing the property can recover without a manual read.
- a0f9bc7: Share DOM child materialization and cleanup across bindings and make unused cycle guard functions removable by bundlers. Both module formats stay within their existing production size limits.
- 0c73ac3: Render ErrorBoundary fallback factories in their own component context. Named JSX helpers can display asynchronous errors and retain their bindings until reset or unmount.
- fbec673: Preserve keyed row identity when a collection expression requires the ordinary JavaScript mapping operation. Editing another row retains component state, uncontrolled input values and focus.

  Retained keyed rows keep keyboard focus and the input selection when the active row moves.

- 7891069: Render keyed HTML void elements without inserting hydration markers inside them. Server-rendered lists can now contain uncontrolled inputs.

  The SSR package bundles its void-element check to support the full declared runtime peer range.

- 64d12a3: Resolve reactive array entries before keyed VNode reconciliation in `insert()`. Lists whose elements are wrapped in `__fictReactive` for reactive keys—such as child prop arrays, reassigned `$store` arrays and imported signal lists—now preserve DOM identity, component state and uncontrolled input drafts across updates and strict SSR hydration.
- 9740341: Apply array values to every matching option of a controlled multiple select, including after option insertion or value replacement.
- 9028a04: Place input and textarea defaults in the server HTML so they are visible before hydration.
- d3a9032: Notify every subscriber when a memo throws during an early read in a batch. Other views now show the same fallback and recover even if the next value matches the previous one.
- 0cc4f2a: Reduce the work needed to update text and child properties. Text bindings now read the live DOM once when repairing external edits.
- a64c53a: Avoid invoking an async producer after abort listeners, iterator teardown or cleanup synchronously dispose it during a refresh.
- 922a393: Remove deleted styles and CSS custom properties when a reused element receives the same mutable style object. Read style getters once per update.
- aa0f07f: Release spread children before switching to a content property, including equal text and repeated changes in the same batch. Keep a single binding while ownership changes.
- 2170841: Update the submitted textarea value when spread children change after control is released, without overwriting subsequent edits.
- ec9a859: Refresh store consumers when freezing or locking a property changes a proxied object or bound method back to its original value. Preserve method identity while the property is only sealed.
- bae49ed: Notify store readers when a setter redefines its own property before throwing. Preserve the exception and avoid invoking the getter during assignment.
- 716b938: Give records inheriting from a store their own reactive identity. Keep shadowed keys independent and resume tracking inherited values and presence when an override is removed.
- b3a2150: Refresh store readers when a getter is replaced or deleted, even if its replacement matches the first result and the getter has since changed through another dependency.
- ba85ed8: Use Object.is for store property values and descriptors. Readers now observe transitions between positive and negative zero and skip repeated NaN writes, including row updates and reconciled stores.
- f4e1c1e: Keep inherited descriptor checks during writes and deletions from subscribing the writing effect to the prototype store.
- af11127: Keep internal store descriptor reads up to date when an array refuses to shrink but its length becomes read-only.
- 11c905f: Retry a memo after its inputs change when a reactive consumer caught an error on the first read. Unobserved callers can still retry directly.

## 0.36.0

### Minor Changes

- fix

## 0.35.0

### Minor Changes

- fix

## 0.34.0

### Patch Changes

- Preserve nested resumable component hosts and their server-rendered children when hydrating a
  compiled insert marker, avoiding duplicate client nodes and premature child rendering.
- Claim existing DOM nodes when hydrating generic intrinsic VNode trees, preserving nested
  resumable hosts and DOM identity instead of replacing the server-rendered subtree.

## 0.33.0

### Minor Changes

- Resolve resumable scopes by their module-qualified `data-fict-t` component identity before
  legacy QRL aliases, preventing components with colliding bundled resume exports from resuming
  through the wrong function while retaining compatibility fallbacks.

## 0.32.0

### Minor Changes

- 8d78aa9: Unify framework and router lazy components around preload, reset, retry, and
  Suspense semantics, including compatibility with legacy router lazy markers.
  Deprecate the router-specific resource helper in favor of `fict/plus` and add
  request cancellation to the retained compatibility implementation.
- 8d78aa9: Add `useContextAccessor` and keep Provider value updates fine-grained without
  silently freezing existing `useContext` consumers. Accessor/effect consumers
  retain descendant state and DOM identity, while setup-time snapshots keep their
  legacy update behavior through compatibility replay.

### Patch Changes

- Keep non-disableable high-threshold effect-flush and root-reentry cycle guards in production,
  with bounded once-per-episode telemetry and queue recovery.
- Preserve native string coercion for raw-text JSX content and isolate component spread inputs so
  compiler-generated component properties cannot leak across instances.

## 0.31.0

## 0.30.1

## 0.30.0

## 0.29.0

## 0.28.0

### Breaking Changes

- **Preview resumability:** replace imports from `@fictjs/runtime/loader` with
  `@fictjs/runtime/experimental/loader`. The former subpath is no longer
  exported; loader options, migrations, diagnostics, and test helpers are now
  explicitly marked experimental.

### Minor Changes

- Fix `createSelector` with custom equality functions so every registered key
  whose selected state changes is notified. Shared key observers remain alive
  until their last owning root is disposed.
- Make compiler/resume store proxies track property presence independently from
  value reads, so deleting and recreating an own `undefined` key updates `in`
  subscribers without spuriously rerunning value-only subscribers.

### Patch Changes

- Apply reactive HTML `select.value` updates with native DOM string semantics:
  coerce once, preserve customized setters, select only the first duplicate,
  clear unmatched values, and repair externally changed duplicate/multiple
  selection even when the cached text is unchanged. Read-only server DOMs use
  the same first-match behavior for consistent SSR output.
- Stop adding overlapping delegated-event index signatures to the global DOM
  `Element` type, allowing strict external TypeScript consumers to check the
  published declarations with `skipLibCheck: false`.

## 0.27.0

### Breaking Changes

- **Preview — resumable SSR snapshots:** current writers emit schema v2, and
  `@fictjs/runtime/loader` now rejects missing-version and v1 snapshots by
  default.
  - Deploy and roll back the SSR writer, HTML/PPR caches, loader, manifest, QRL
    chunks, and external stream runtime as one compatibility unit. Purge
    derived HTML and document caches when switching builds.
  - For known legacy output, explicitly select `raw-props` for unversioned
    v0.5-v0.8 or v1 v0.9-v0.21 writers, and `encoded-props` for v1
    v0.22-v0.26 writers. The correct dialect cannot be inferred from payload
    bytes.
  - `onSnapshotRejected` runs once after the loader removes its resumable
    listeners, observers, and prefetch state; the application owns the CSR
    mount. `onSnapshotIssue` only reports diagnostics.

### Minor Changes

- Preserve the full v2 value model across scope slots and props, including
  shared and circular references, array holes, symbol keys, supported built-ins,
  and literal marker-shaped objects. Malformed containers, slot maps, scope
  maps, symbol references, and partial snapshots now fail closed.
- Isolate loader installations, snapshot state, event work, and resume
  deduplication per `Document`. Multiple initial or streamed snapshots,
  nested scopes, shadow-root removals, canceled imports, and destroyed SSR
  scopes now settle and clean up without leaking into sibling documents.
- Preserve user edits to inputs, selects, and contenteditable nodes across
  handler imports and resume failures; restore delegated event targets, canceled
  control defaults, owner context, manifest URLs relative to the document base,
  and cross-realm DOM/prefetch behavior.
- Isolate child, conditional, portal, Suspense, and ErrorBoundary
  materialization from parent effects while retaining the intended explicit
  getter, assigned-child, and branch dependencies.
- Make root/effect cleanup, scheduler flushing, guard queues, batches,
  transitions, fallback replacement, memo disposal, mount callbacks, and
  chained Suspense resolution deterministic under reentrancy and thrown or
  undefined-valued failures. DevTools hook failures are contained.
- Validate dynamic DOM names and preserve qualified namespace prefixes,
  reserved-prefix rules, template-content ownership, a shared Fragment identity,
  and the correct HTML/SVG/MathML context across deferred rendering.
  Development-only DOM lookup tables are removed from production bundles.

## 0.26.0

### Minor Changes

- Harden runtime lifecycle cleanup, hydration/resume validation, store platform
  objects, SSR session boundaries, and internal bundler behavior for the 0.26
  release train.
  - Dynamic inserts, nested `BindingHandle` children, portals, assigned event
    handlers, and DOM spread/list bindings now clean up with their owner roots
    more consistently.
  - Hydration/resume state now fails closed for invalid internal snapshots,
    serialized references, nested hydration scopes, root-guard rejections, and
    loader document boundaries.
  - Store proxies now keep URL, URLSearchParams, and other platform objects raw
    to avoid internal-slot receiver errors.
  - Tree-shaken internal bundles now preserve DOM creation registration for
    `spread` and `assign` helpers.

## 0.25.0

### Minor Changes

- Publish the runtime with the 0.25 release train.
  - No runtime API behavior changed in this release.

## 0.24.0

### Minor Changes

- Prevent dynamic child bindings from tracking signal reads that happen while a
  child node or component is being created.
  - Conditional children now avoid unnecessary remounts when setup-only signals
    read during child creation are updated later.

## 0.23.0

### Minor Changes

- Migrate runtime package builds from `tsup` to `tsdown` while preserving the
  public runtime, JSX runtime, JSX dev runtime, internal, loader, and development
  entrypoints across CJS and ESM outputs.
  - Clean builds continue to regenerate the full runtime artifact set before
    publication.

## 0.22.0

### Minor Changes

- df4ed26: Harden runtime scheduling, store, and recovery semantics after the
  release verification gate.
  - Pending flush queues now survive throwing effects and cleanup callbacks, and
    cached memo errors are rethrown instead of returning stale values.
  - Effects that write their own dependencies are scheduled for another pass
    instead of being skipped.
  - Stores now support Map/Set-like collections and internal-slot objects with
    coarse-grained notifications.
  - Duplicate keyed-list identities are pruned after each diff, and
    array-shaped `resetKeys` are compared element-by-element.

## 0.21.0

### Minor Changes

- Make tracked branch remounts transactional, preserve foreign control state, and harden cleanup registries, hydration diagnostics, and resumable event recovery.

## 0.20.0

### Minor Changes

- Add explicit reactive getter enforcement, snapshot migrations, loader diagnostics, hydration warnings, and devtools protocol helpers.

## 0.19.0

### Minor Changes

- Publish runtime with the library metadata and cache-fingerprint release train; no runtime API behavior changed in this release.

## 0.18.0

### Patch Changes

- Publish runtime with the strict diagnostics release train; no runtime API behavior changed.

## 0.17.1

### Patch Changes

- Harden cleanup ownership, delegated/spread event semantics, DOM spread children, ref assignment, provider rendering, and hydration spread handling.

## 0.17.0

### Minor Changes

- Add resumable event prop typings and stabilize relative QRL lookup, first-event hydration control state, and data URL imports.

## 0.16.0

### Minor Changes

- Publish runtime with the map-key validation and tooling analysis release; no runtime behavior changed in this release.

## 0.15.0

### Minor Changes

- Lazily allocate store signals, reset SSR tracking state when disabled, and clear delegated/tuple handlers on prop updates.

## 0.14.0

### Minor Changes

- Document multi-document rendering expectations and clean lint-only runtime paths.

## 0.13.0

### Minor Changes

- Publish runtime with the MCP launch release train; no runtime behavior changed in this release.

## 0.12.0

### Minor Changes

- Publish runtime with the strict-guarantee fixture release; no runtime behavior changed in this release.

## 0.11.0

### Minor Changes

- Use ownerDocument consistently for keyed lists, portals, markers, text bindings, and loader prefetch links.

## 0.10.0

### Minor Changes

- Guard resumable loader event failures, handle rejected async transitions, and keep effect timing instrumentation out of production hot paths.

## 0.9.0

### Minor Changes

- Reduce tracked-branch churn, avoid duplicate fallback renders, expand patch coverage, and harden structural patching.

## 0.8.0

### Minor Changes

- Publish runtime with the compiler HIR invariant release; no runtime behavior changed in this release.

## 0.7.0

### Minor Changes

- Harden signal dependency cleanup, transition pending state, non-reactive binding escapes, nested store reconciliation, and callback-prop getter fallback.

## 0.6.0

### Minor Changes

- Publish runtime with the compiler control-flow and HIR release; no runtime behavior changed in this release.

## 0.5.2

### Patch Changes

- Publish runtime with the SSR streaming release; no runtime API behavior changed in this patch.

## 0.5.1

### Patch Changes

- Fix effect cleanup semantics, list rest parameters, and ShadowRoot list handling.

## 0.5.0

### Minor Changes

- Publish runtime with SSR hydration and event handling coverage; no standalone runtime API changed in this release.

## 0.4.0

### Minor Changes

- Refresh runtime package metadata for release packaging.

## 0.3.0

### Minor Changes

- Improve reactive runtime behavior, simplify event delegation, and drop queues when cycle guards are exceeded.

## 0.2.3

### Patch Changes

- Publish runtime with the cross-module metadata release; no runtime behavior changed in this patch.

## 0.2.2

### Patch Changes

- Fix store cache behavior and dangerouslySetInnerHTML support.

## 0.2.1

### Patch Changes

- Fix `$state`/`$memo` macro integration and runtime type annotations.

## 0.2.0

### Minor Changes

- Fix suspended rendering behavior and add cycle protection coverage.

## 0.1.0

### Minor Changes

- Fix DOM binding and lifecycle behavior, and add explicit createRoot inheritance opt-in.

## 0.0.15

### Patch Changes

- Publish runtime with the props API release train.

## 0.0.14

### Patch Changes

- Unify the delegated event list, refactor public exports, and remove `useProp`.

## 0.0.13

### Patch Changes

- Use fine-grained keyed lists for unkeyed rendering and keep list items as raw primitives.

### Breaking Changes

- Remove list-container helper exports (`createKeyedListContainer`, `createKeyedBlock`, `moveMarkerBlock`, `destroyMarkerBlock`, `getFirstNodeAfter`) from the public runtime API; use `createKeyedList` instead.

## 0.0.12

### Patch Changes

- Fix ESM key handling, disposal, reorderBySwap, and runtime types.

## 0.0.11

### Patch Changes

- Fix effect cleanup behavior.

## 0.0.10

### Patch Changes

- Improve early runtime performance and integration stability.

## 0.0.9

### Patch Changes

- Fix host root, SVG, and list rendering behavior.

## 0.0.8

### Patch Changes

- Fix dependency tracking for store and reactivity updates.

## 0.0.7

### Patch Changes

- Fix runtime package configuration.

## 0.0.6

### Patch Changes

- Align runtime package version metadata.

## 0.0.5

### Patch Changes

- Fix compiler hoisted-function handling.

## 0.0.4

### Patch Changes

- Fix runtime event handler behavior.
- Fix compiler accessor handling.
