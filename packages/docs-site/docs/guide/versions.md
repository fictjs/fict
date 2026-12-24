---
type: guide
title: Versions and support
description: Match the Fict compiler and runtime in an application to their documentation.
owner: Fict maintainers
status: active
tags: [guide, releases, tooling]
---

# Versions and support

Run `npm ls fict @fictjs/runtime @fictjs/compiler @fictjs/vite-plugin` in the
application to identify the installed versions. A project using pnpm can run
`pnpm list --depth Infinity` to inspect the same dependencies.

| Package version | Documentation                                                                                                                                              |
| --------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 0.36.0          | [Release-tagged README](https://github.com/fictjs/fict/blob/v0.36.0/README.md) and [reference documents](https://github.com/fictjs/fict/tree/v0.36.0/docs) |
| 0.37.0          | [Release-tagged README](https://github.com/fictjs/fict/blob/v0.37.0/README.md) and [reference documents](https://github.com/fictjs/fict/tree/v0.37.0/docs) |
| 0.38.0          | [Release-tagged README](https://github.com/fictjs/fict/blob/v0.38.0/README.md) and [reference documents](https://github.com/fictjs/fict/tree/v0.38.0/docs) |
| Other releases  | Select the corresponding [Git tag](https://github.com/fictjs/fict/tags) to read that version's README and API reference.                                   |

Use the same version of `fict`, `@fictjs/runtime`, `@fictjs/compiler` and
`@fictjs/vite-plugin`. The router, SSR and Webpack adapter have independent
versions. Check their peer and dependency ranges when upgrading. Pin exact
versions when testing a release candidate and verify that the application
resolves a single copy of `@fictjs/runtime`.

Browser DevTools is maintained separately. Its Vite plugin and browser extension can be
built from the repository. The [DevTools guide](https://github.com/fictjs/fict/tree/main/packages/devtools)
describes the supported hosts and setup.

For a compiler diagnostic, include its code, the source expression, and the
compiler version in an [issue](https://github.com/fictjs/fict/issues). For a
stale view, missing error message, or lost input focus, include the UI action and
the expected result so that the same behavior can be tested in a browser.
