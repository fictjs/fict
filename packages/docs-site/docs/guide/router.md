---
type: guide
title: Routing
description: Client and server routing with @fictjs/router, nested layouts, params, search params, and route guards.
owner: Fict maintainers
status: active
tags: [guide, router, navigation]
---

# Routing

`@fictjs/router` is Fict's first-party reactive router supporting browser, hash, memory, and static (SSR) history modes, nested layouts via `<Outlet />`, reactive params/search params, navigation guards, and lazy routes.

## Install

```bash
npm install @fictjs/router
```

## Basic setup

```tsx
import { Router, Route, Link, Outlet, useParams } from '@fictjs/router'

function Home() {
  return <p>Welcome</p>
}

function Layout() {
  return (
    <div>
      <nav>
        <Link to="/">Home</Link>
        <Link to="/users/42">User 42</Link>
      </nav>
      <main>
        <Outlet />
      </main>
    </div>
  )
}

function UserProfile() {
  const params = useParams()
  return <h1>User {params().id}</h1>
}

export function App() {
  return (
    <Router>
      <Route path="/" component={Layout}>
        <Route path="" component={Home} />
        <Route path="users/:id" component={UserProfile} />
      </Route>
    </Router>
  )
}
```

## Common hooks

| Hook                      | Returns                            | Purpose                                                |
| ------------------------- | ---------------------------------- | ------------------------------------------------------ |
| `useParams()`             | Reactive accessor `() => Params`   | Current dynamic route parameters                       |
| `useSearchParams()`       | `[accessor, setSearchParams]`      | Read and update URL query parameters                   |
| `useLocation()`           | Reactive accessor `() => Location` | Current pathname, search, hash, and state              |
| `useNavigate()`           | `(to, options?) => void`           | Programmatic navigation                                |
| `useBeforeLeave(handler)` | `void`                             | Guard against accidental navigation with unsaved edits |
| `useIsRouting()`          | Reactive accessor `() => boolean`  | Pending route transition indicator                     |

## History modes

- `<Router>` — HTML5 History API (`createBrowserHistory`)
- `<HashRouter>` — Hash URLs (`#/posts/1`) for static hosting without server rewrites
- `<MemoryRouter>` — In-memory history for tests
- `<StaticRouter url={req.url}>` — Server-side rendering

For data queries, form actions, and lazy routes, see [`@fictjs/router` README](https://github.com/fictjs/fict/blob/main/packages/router/README.md).
