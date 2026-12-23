---
'@fictjs/runtime': patch
'@fictjs/compiler': patch
---

Hydrate components and render helpers whose JSX has no single root element. With `return <>{user ? children : <p>Log in</p>}</>`, `<main><Guard>...</Guard></main>` showed its content twice after hydration, or stopped with "Cannot read properties of null". A helper that was called in component children, in a prop or between array items, as in `<Card>Status: {badge()}</Card>`, took over the server nodes in front of it. Components with `<><button onClick$={...}>...</button></>` did not update after they resumed.

The server puts every such fragment between two comments now, which adds 42 bytes of HTML for each, and the client claims it as one range. Deploy the server and the client build together.

Content that waits for `$async` data, such as `{user ? <b>{user.name}</b> : null}`, hydrates on runtimes without `AsyncLocalStorage`, too. The edge build of `@fictjs/ssr` left out some markers there, and the element was empty after hydration.
