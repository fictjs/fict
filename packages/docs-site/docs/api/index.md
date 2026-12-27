# API Reference

Fict splits its public surface into three import paths. Choose the narrowest stable entry point for the job.

## `fict`

The main application API:

| Area                   | APIs                                                                                                         |
| ---------------------- | ------------------------------------------------------------------------------------------------------------ |
| Compiler macros        | [`$state`](./state.md), [`$effect`](./effect.md), [`$async`](./async.md)                                     |
| Derived and deep state | `$memo`, `createMemo`, `createEffect`, [`$store`](./store.md)                                                |
| Lifecycle              | [`onMount`](./on-mount.md), [`onDestroy`](./on-destroy.md), `onCleanup`, `createRoot`                        |
| Rendering              | [`render`, `hydrate`, `createPortal`, `createRef`](./render.md), `Fragment`                                  |
| Boundaries             | [`Suspense`, `ErrorBoundary`, `createSuspenseToken`](./boundaries.md)                                        |
| Scheduling             | [`batch`, `untrack`](./render.md), [`startTransition`, `useTransition`, `useDeferredValue`](./transition.md) |
| Props                  | `prop`, `mergeProps`, `keyed`                                                                                |

## `fict/plus`

Async and code-splitting utilities:

| API                         | Purpose                                               |
| --------------------------- | ----------------------------------------------------- |
| [`resource`](./resource.md) | Cached, cancellable async data with optional Suspense |
| [`lazy`](./lazy.md)         | Lazy component loading with Suspense & preloading     |

`$store` and `$memo` are still re-exported here for compatibility, but new code should import them from `fict`.

## `fict/advanced`

Escape hatches and library-building primitives:

| API                                                                               | Purpose                                          |
| --------------------------------------------------------------------------------- | ------------------------------------------------ |
| [`createSignal`](./signal.md)                                                     | Shared scalar or low-level reactive cell         |
| `createAsyncMemo`                                                                 | Low-level async graph node backing `$async`      |
| `createRenderEffect`                                                              | Low-level render-effect primitive                |
| [`createContext`, `useContext`, `useContextAccessor`, `hasContext`](./context.md) | Scoped dependency injection                      |
| `reactive`, `nonReactive`, `unwrap`                                               | Explicit reactive getter boundaries              |
| `createSelector`, `createScope`, `runInScope`, `effectScope`                      | Fine-grained subscription and ownership controls |

Application components normally need only `fict` plus `resource` or `lazy` from `fict/plus`.

## Compiler requirement

`$state`, `$effect`, and `$async` are compile-time macros. Use `@fictjs/vite-plugin`, `@fictjs/webpack-plugin`, or another supported Fict compiler integration. If uncompiled code reaches the runtime macro stubs, Fict throws an explicit diagnostic.
