---
'@fictjs/runtime': patch
'@fictjs/compiler': patch
---

Keep early returns live wherever their condition comes from. The documented `const user = users.read(id); if (user.loading) return <p>Loading…</p>` failed with `FICT-R006` under the default `strictGuarantee`, and stayed at its first branch in opt-out builds. The same happened with a `$store` that the component creates and with a store or request that a hook returns, whole, in an object or in an array, also from another module. A `return` that chooses, as in `if (loading) return <Spinner />; return error ? <Failure /> : <Page />`, is supported too; it was reported, and opt-out builds kept the first choice or failed with `FICT-OXC-EMIT-CONDITIONAL-RETURN`.

Do not evaluate a memo again when the only view that reads it renders again. A component that branches on the state of a `query` sent its failed request over and over, and never showed the error.

Report `FICT-R006` in more places where setup keeps the first value of a hook result:

- `const busy = usePosts().loading` takes a member of a store or request, which the hook creates, in the expression that calls the hook. Write `const posts = usePosts()` first.
- A getter or function of a hook result that setup calls, as in `const total = cart.total()`, when the hook itself reads the state during its setup.
- `let`, element and field writes with a value that is destructured from a hook result (`const { total } = useCart(); let next = 0; next = total + 1`).

Fix the internal error `FICT-HIR-RUNTIME-BINDING` for a hook that returns a `$store` of its module when nothing in the file writes this store.
