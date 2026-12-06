---
'fict': patch
---

Warn in development when `resource` `read()` or `mutate()` receives a function that is not marked with `reactive()`. Such a function is passed to the fetcher as the argument value rather than called, so a getter written as `read(() => ({ id }))` silently fetched with the function itself. The `read` documentation now says which getters are called.
