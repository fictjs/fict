# @fictjs/router

![Node CI](https://github.com/fictjs/fict/workflows/CI/badge.svg)
![npm](https://img.shields.io/npm/v/%40fictjs%2Frouter.svg)
![license](https://img.shields.io/npm/l/%40fictjs%2Frouter)

Reactive router for Fict applications with nested layouts, typed params, search params, navigation guards, lazy routes, and SSR support.

## Install

```bash
npm install @fictjs/router
# or
pnpm add @fictjs/router
```

## Quick Start

```tsx
import { Router, Route, Link, Outlet, useParams, useNavigate } from '@fictjs/router'

function Home() {
  return <p>Home</p>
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
  const navigate = useNavigate()
  return (
    <section>
      <h1>User {params().id}</h1>
      <button onClick={() => navigate('/')}>Back</button>
    </section>
  )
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

## Main Exports

- **Routers & components:** `Router`, `HashRouter`, `MemoryRouter`, `StaticRouter`, `Routes`, `Route`, `Outlet`, `Link`, `NavLink`, `Form`, `Navigate`, `Redirect`
- **Hooks:** `useParams`, `useSearchParams`, `useLocation`, `useNavigate`, `useMatches`, `useMatch`, `useIsActive`, `useIsRouting`, `useBeforeLeave`, `useRouteData`, `useRouteError`
- **Data & code splitting:** `query`, `action`, `revalidate`, `preloadQuery`, `lazy`, `lazyRoute`, `createLazyRoutes`
- **Scroll restoration:** `createScrollRestoration`, `configureScrollRestoration`

See the [Routing guide](https://fictjs.github.io/fict/guide/router) and [Fict repository](https://github.com/fictjs/fict) for full documentation.
