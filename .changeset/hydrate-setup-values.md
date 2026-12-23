---
'@fictjs/runtime': patch
'@fictjs/compiler': patch
---

Hydrate JSX that exists before its place in the page is reached. These shapes showed their content twice, in the wrong order or not at all after hydration:

- JSX that setup keeps from a function which the file cannot see through: an imported or returned function, a prop, or a member of a context value. `const badge = renderBadge(user); return <Card>Hello {badge}</Card>` is an example, and so are such values in an object, an array, a branch or a derived `const`, and JSX that a hook returns.
- Props that a wrapper tests, splits or passes on: `{props.icon && <span>{props.icon}</span>}`, `const { icon, ...rest } = props` and `<section {...props} />`.
- An `ErrorBoundary` whose content fails on the server, in the browser or in both, also in streamed HTML. The fallback appeared twice or next to the content.

The server puts a comment in front of the fallback of a boundary that failed. Deploy the server and the client build together.
