---
'@fictjs/vite-plugin': patch
---

Resolve reactive metadata from the original package when Vite pre-bundles a dependency. Derived values from hooks now stay reactive across development server restarts without an `optimizeDeps.exclude` entry.

Keep Vite 7 watchers closed when pending requests finish and allow Vite 8 to resolve HTML entry points during a full reload.
