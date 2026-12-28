---
type: test-plan
title: External admin qualification
description: Browser qualification of the Marmelab hash-routed admin with installed Fict packages.
owner: Fict maintainers
status: active
tags: [e2e, applications, reactivity, release]
---

# External admin qualification

Run `pnpm test:external-admin` with Chromium installed through `pnpm exec playwright install chromium`. The release verification runs the same command. It builds and packs the current compiler, host native addon, runtime, facade and Vite integration, then installs the tarballs together in a fresh project. The application uses Vite 8.1.0, Rolldown 1.1.3 and TypeScript 6.0.3.

The input is the [admin used by Guillaume Pierson](https://github.com/marmelab/fict-exploration/tree/79e1759168c0c3337972628805d987ad6958e3ce/admin). A checkout with this Git object can be supplied through `FICT_EXTERNAL_ADMIN_CHECKOUT`. Both paths read source from the pinned commit.

| Source                                                                                                                                                      | Browser configurations                                               |
| ----------------------------------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------- |
| Original admin                                                                                                                                              | Development and production, each with DOM templates and VNode output |
| Same admin using component state for the hash, inline resource arguments, direct props in row callbacks, a computed record field and a named error fallback | The same four configurations                                         |

Each version passes the application's TypeScript check. Chromium opens the list and detail views, revisits cached data, navigates away from a pending request, waits for its late response, reads the error shown after a 404, and navigates back to cached data. The test asserts the five request paths and the absence of uncaught page errors. A controlled HTTP route supplies deterministic list data, error responses and response ordering.

`test-results/external-admin.json` records the source revisions, tarball digests, compiler and browser versions, request traces and production JavaScript sizes. Byte totals include every emitted JavaScript asset. Each asset is gzipped separately. CSS, HTML, network latency and server execution time are outside these measurements.

Each production case includes `runtimeSourceBytes`. The check builds a second time with hidden source maps and verifies that every JavaScript asset has the same digest. It follows each mapped segment through the installed package maps to estimate the minified bytes from individual source files. Shared code, application modules and unmapped bytes prevent these figures from measuring the transfer cost of a single feature. See [the CSR measurements](../csr-application-size.md) for a comparison by source and the separate counter checks in `sharedCounterGzipBytes`.

## What changed for this application

| Case                       | Earlier behavior observed locally                                                                                                                                                                                      | Candidate behavior checked                                                                                                                                                                                              |
| -------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Hash router                | 0.36.0 rejected the component-state listener. Reading a manual signal through the local route parser into a component `const` left the route on Posts.                                                                 | A listener with matching cleanup can write component state. A local data parser that reads a signal updates the displayed route. Unknown callbacks still receive an ownership diagnostic.                               |
| Cross-module readers       | Importing a plain function or hook method that read a signal into a component setup `const` could silently freeze across module boundaries.                                                                            | Schema 3 identifies known synchronous readers. The compiler diagnoses a stale setup snapshot of a known reader with `FICT-R006`. Coverage depends on static call resolution and the metadata available to the consumer. |
| Resource arguments         | In 0.36.0 a named argument in the same module displayed Posts after switching to Users. The imported-resource variant updated. Inline objects and an imported resource's marked accessor triggered strict diagnostics. | Inline values, named values and `reactive(() => …)` track changes for locally declared, imported and re-exported resources. A read inside an ordinary event handler captures that event's argument.                     |
| Configured rows and fields | 0.36.0 rejected the direct prop read in a row callback and the computed record read in JSX. A type annotation or an extracted helper changed the result.                                                               | The project's array type supplies the synchronous map contract. Changing either the record or the displayed key updates a computed JSX field. A selector accepts the original row ID, including string IDs.             |
| Async error message        | On 0.36.0 the lowercase named fallback produced an empty error box, and the capitalized helper could fail while acquiring its render context. An inline callback and a component wrapper displayed the message.        | The boundary renders the named fallback in a live component context. The admin displays the failed request's message and recovers on navigation.                                                                        |
| Suspense detail loop       | 0.21.0 reached 10,001 effect runs. The same older compiled application completed its request on the 0.36.0 runtime.                                                                                                    | Repeated list/detail visits use cached responses. A late response after a route switch leaves the new route intact.                                                                                                     |

The native regressions also exercise the API reference's timer, callback cleanup and opaque calls. The Vite consumer verifies dependency filenames and default warnings on both fresh and cached builds. See the [compiler admin contracts](../../scripts/native-compiler-admin-contracts.test.mjs), [resource regressions](../../scripts/native-compiler-resource-regressions.test.mjs) and [Vite diagnostics checks](../../scripts/lib/external-vite-diagnostics.mjs).

## Consumer measurements

The first five rows are historical production JavaScript sizes in decimal kB for the pinned admin, using the [author's lockfile](https://github.com/marmelab/fict-exploration/blob/79e1759168c0c3337972628805d987ad6958e3ce/pnpm-lock.yaml). The final four rows use locally packed Fict `0.38.0` workspace packages from `7ae1f402` on Vite 8.1.0 and Rolldown 1.1.3. A published release with the same version can contain different code.

| Framework and configuration            | Minified kB | Gzip kB |
| -------------------------------------- | ----------: | ------: |
| Solid 1.9.15                           |       22.40 |    8.44 |
| Svelte 5.57.0                          |       43.03 |   16.47 |
| Vue 3.6.0-rc.9 Vapor                   |       76.12 |   28.31 |
| Fict 0.36.0, default                   |      111.15 |   35.83 |
| React 19.3.0                           |      224.21 |   69.93 |
| Fict `7ae1f402`, original, default DOM |      124.73 |   42.16 |
| Fict `7ae1f402`, original, VNode       |      102.48 |   35.03 |
| Fict `7ae1f402`, natural, default DOM  |      118.93 |   40.24 |
| Fict `7ae1f402`, natural, VNode        |       97.07 |   33.27 |

See [the validation report](../v1-rc-real-world-validation.md) for exact bytes and a comparison with `77984aac` built using the same procedure.

The release gate also updates every tenth label in a 1,000-row DOM list and swaps two rows. It checks all DOM identities, field focus and the unsaved value. It records eleven click-to-microtask samples after two warmups. The check compares visible behavior and does not enforce a wall-clock threshold.

| Data source                           | Fict 0.36.0, retained after update / swap | `7ae1f402`, retained after update / swap | Local median ms, 0.36.0 / `7ae1f402` |
| ------------------------------------- | ----------------------------------------: | ---------------------------------------: | -----------------------------------: |
| Manual signal with replaced array     |                                     0 / 0 |                            1,000 / 1,000 |                           69.2 / 0.9 |
| Nested store with deep indexed writes |                   Build stopped at FICT-H |                            1,000 / 1,000 |                              — / 0.3 |
| State with replaced array             |                             1,000 / 1,000 |                            1,000 / 1,000 |                            1.3 / 0.9 |

These samples use Chromium 145 on an Apple M1 Max, with no CPU throttling. The other frameworks' admin sizes above do not provide runtime measurements for this workload. The author's [js-framework-benchmark measurements](https://marmelab.com/blog/2026/10/22/what-ficts-compiler-cant-see.html) use a different harness, computer and framework versions.
