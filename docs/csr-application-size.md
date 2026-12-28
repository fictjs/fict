---
type: report
title: Production CSR bundle measurements
description: Gzip transfer size for local and imported TSX counters, a keyed table and the external admin with locally packed Fict packages.
owner: Fict maintainers
status: active
tags: [performance, bundle-size, validation]
---

# Production CSR bundle measurements

Moving a counter into its own module costs **250 gzip bytes** on Vite 7.3.8
in this comparison. The gap was 14,226 bytes. The imported counter now fits
in 10,000 bytes on Vite 7.3.8 and 8.4.6. It takes 11,616 bytes on the admin's
pinned Vite 8.1.0. The larger admin still uses general rendering.

## Application JavaScript

We installed separate sets of local `0.39.0` tarballs from `a5b77164` and
`7651df9f` on macOS arm64 with Node 24.16.0. Both use the native compiler,
default DOM output, production mode, `strictGuarantee: true` and a disabled
plugin cache. Each cell shows earlier → later gzip bytes for the entire
self-contained JavaScript entry.

| Entry                                        |      Vite 7.3.8 |      Vite 8.1.0 |      Vite 8.4.6 |
| -------------------------------------------- | --------------: | --------------: | --------------: |
| Local function                               |   9,541 → 9,455 | 11,404 → 11,281 |   9,136 → 9,046 |
| Local arrow                                  |   9,545 → 9,460 | 11,407 → 11,284 |   9,142 → 9,048 |
| Two buttons and a derived value              |   9,609 → 9,520 | 11,461 → 11,346 |   9,212 → 9,115 |
| Same file with a named export                |  23,787 → 9,720 | 24,990 → 11,633 |  22,668 → 9,286 |
| Direct import                                |  23,767 → 9,705 | 24,979 → 11,616 |  22,659 → 9,271 |
| Direct import with HTML attributes           |  23,805 → 9,736 | 25,024 → 11,662 |  22,704 → 9,316 |
| Local wrapper around an import               |  23,801 → 9,776 | 25,003 → 11,681 |  22,679 → 9,335 |
| Imported wrapper around a private child      |  23,790 → 9,772 | 24,995 → 11,680 |  22,673 → 9,337 |
| `counter-basic` as checked in                | 25,997 → 11,400 | 26,929 → 13,025 | 24,378 → 10,912 |
| `counter-basic` with a separate child module | 26,000 → 25,955 | 26,939 → 26,943 | 24,396 → 24,283 |
| Local keyed table                            | 18,592 → 18,376 | 21,536 → 21,295 | 18,121 → 17,892 |
| Exported keyed table                         | 32,065 → 19,019 | 33,185 → 21,985 | 30,619 → 18,522 |

### When the renderer can shrink

The [local and imported counters](../scripts/lib/csr-application.mjs) mount
through public `render`. Previously the generic root materializer could
convert arbitrary VNodes to DOM, keeping reconciliation reachable even on
an HTML-only page. For a direct named or default import the Vite plugin
now verifies the [producer in this build](./custom-compiler-host.md#optional-template-information-for-a-single-build).
The compiler can select a template mount at that call. The exported
function keeps its SVG and MathML fallback for other callers. Private
wrappers can also forward the mount while retaining each component's setup
and teardown.

The [unchanged example](../examples/counter-basic/src/main.tsx) passes
`count`, `inc` and `double` to a local child. The compiler can use the
existing proof that `double` is scalar at its single call. The live getter,
effect and previous-value cleanup still run. In the separate-child variant
we moved just `Counter` and its `$effect` import into a second module.
That public component can receive arbitrary values from other callers.
Its dynamic child still needs general insertion. A TypeScript `number`
annotation alone cannot justify a text-only binding.

The [keyed table](../scripts/fixtures/runtime-benchmark/main.tsx) exports
`App` by default. The local variant removes only `export default App`.
Both builds can now drop VNode reconciliation. The local variant remains
above 16,000 gzip bytes.

## External admin

The [pinned admin](./testing/external-admin.md) at `79e17591` uses Vite 8.1.0,
Rolldown 1.1.3 and TypeScript 6.0.3. The natural variant removes application
workarounds. Both variants passed the list, detail, navigation, delayed
request and error checks in development and production with both renderers.
The table sums each production JavaScript asset after individual compression.

| Variant  | Output |    Minified bytes |      Gzip bytes | Gzip change |
| -------- | ------ | ----------------: | --------------: | ----------: |
| Original | DOM    | 124,947 → 124,176 | 42,228 → 42,191 |         -37 |
| Original | VNode  | 102,671 → 102,544 | 35,084 → 35,185 |        +101 |
| Natural  | DOM    | 119,139 → 118,368 | 40,330 → 40,309 |         -21 |
| Natural  | VNode  |   97,267 → 97,137 | 33,337 → 33,440 |        +103 |

The DOM build still exceeds 35,000 gzip bytes. List cells use runtime
field lookups, the route can replace a subtree and resources can suspend
or fail. These operations still reference the general renderer. The
VNode builds omit the keyed list helper entirely. Their minified JavaScript
shrank slightly while their compressed assets grew by about 0.3%.

### Source attribution

These are approximate **minified bytes before compression** from
`runtimeSourceBytes`. Hidden source maps must reproduce the exact measured
JavaScript. A shared function can serve several features. These columns
cover selected files and cannot predict the gzip savings from removing
a feature.

| Build          |      Keyed list | Dynamic children | Resources and boundaries | Shared DOM and bindings |
| -------------- | --------------: | ---------------: | -----------------------: | ----------------------: |
| Original DOM   | 11,061 → 10,271 |    8,824 → 9,000 |          16,542 → 16,821 |         27,766 → 27,751 |
| Original VNode |           0 → 0 |    5,902 → 6,082 |          16,558 → 16,836 |         26,960 → 26,805 |
| Natural DOM    | 11,050 → 10,269 |    8,824 → 9,005 |          16,530 → 16,814 |         27,766 → 27,753 |
| Natural VNode  |           0 → 0 |    5,895 → 6,083 |          16,558 → 16,833 |         26,959 → 26,807 |

- The keyed list column counts `runtime/list-helpers.ts`.
- Dynamic children combine `compiled-children.ts` and `vnode-reconcile.ts`,
  including cleanup when a DOM callback interrupts a move.
- Resources and boundaries combine `fict/resource.ts` with `async-state.ts`,
  `async-tracking.ts`, `async-source.ts`, `boundary-children.ts`, `suspense.ts`,
  `suspense-lease.ts` and `error-boundary.ts`. Some reader tracking moved out
  of `signal.ts`, which fell from 16,336 to 15,994 bytes in the original DOM build.
- Shared DOM and bindings combine `dom.ts` and `binding.ts`. The remaining
  sources include node operations, reactive primitives and application code.

## Local timing checks

Each cell shows earlier → later median milliseconds on one machine.
Chromium 145.0.7632.6 ran two sets of 48 pairs per entry with reversed
page order, five warmups per set, alternating execution order, seeded table
data and garbage collection before each run. Times cover script execution
through one microtask turn for clicks or two for table operations. They
exclude painting. The table is local unless marked exported.

| Operation                            |    Vite 7.3.8 |    Vite 8.1.0 |    Vite 8.4.6 |
| ------------------------------------ | ------------: | ------------: | ------------: |
| 5,000 clicks on the local counter    | 14.40 → 15.00 | 13.95 → 14.00 | 14.80 → 14.60 |
| 5,000 clicks on the imported counter | 14.40 → 14.40 | 14.00 → 14.10 | 14.60 → 14.90 |
| Create 10,000 rows                   | 47.20 → 47.55 | 47.35 → 47.00 | 48.30 → 48.25 |
| Update 1,000 labels                  |   2.00 → 2.10 |   2.05 → 2.10 |   2.10 → 2.20 |
| Swap two rows                        |   2.30 → 1.45 |   2.40 → 1.50 |   2.80 → 1.70 |
| Clear the table                      | 10.40 → 10.40 | 10.50 → 10.50 | 10.80 → 10.60 |
| Create 10,000 rows, exported table   | 47.90 → 47.20 | 46.95 → 46.20 | 47.40 → 47.20 |
| Swap two rows, exported table        |   2.40 → 1.40 |   2.20 → 1.30 |   2.30 → 1.50 |

Swapping two rows in the 10,000-row table improved across all three builds.
Creation and counter clicks showed no consistent improvement. In 14 paired
heap samples per Vite version the median used JavaScript heap with 1,000
local rows changed by less than 0.1%. After clearing and ten more
create/update/clear cycles, both versions retained the same median numbers
of DOM nodes and event listeners.

### Compilation and bundling

Median CPU milliseconds per native production transform across 135 paired
batches include the supplied metadata for the importing entry. Module
resolution and bundling run outside that measurement.

| Module                           | `a5b77164` | `7651df9f` |
| -------------------------------- | ---------: | ---------: |
| Local counter                    |      0.737 |      0.745 |
| Producer of the imported counter |      0.515 |      0.530 |
| Entry importing the counter      |      0.362 |      0.382 |
| `counter-basic`                  |      1.383 |      1.411 |
| Local keyed table                |      8.131 |      8.108 |
| Exported keyed table             |      8.122 |      8.151 |

For comparison, these are median wall-clock milliseconds across 17 paired
Vite builds after three warmups. Each build uses a fresh plugin instance,
the same installed packages as the size test, and in-memory output. The
host process stays warm and the plugin cache stays disabled.

| Entry           |    Vite 7.3.8 |  Vite 8.1.0 |  Vite 8.4.6 |
| --------------- | ------------: | ----------: | ----------: |
| Local counter   | 134.3 → 133.8 | 26.5 → 26.4 | 25.9 → 25.9 |
| Direct import   | 191.1 → 145.6 | 30.4 → 27.3 | 30.4 → 26.4 |
| `counter-basic` | 190.3 → 155.9 | 29.0 → 28.4 | 27.1 → 28.2 |
| Exported table  | 238.5 → 193.4 | 52.3 → 49.7 | 50.2 → 49.8 |

## Reproduce the regression checks

After building the workspace, use the following commands. Release checks
enforce behavior and size. Timings above describe the local comparison.

- `pnpm test:csr-size` builds ten production entries. Each must emit
  identical JavaScript with and without `statePreservingHmr` and with
  hidden source maps. The check rejects any mapped VNode reconciliation
  code. Gzip limits are 10,000 bytes per local or shared counter, 12,000
  for `counter-basic`, 19,000 for the local table and 20,000 for the
  exported table. Chromium checks text identity, effect logs, 10,000 rows,
  1,000 edited labels, row identity after swapping and cleanup. Separate
  builds exercise cache invalidation, cycles and late producer replacement.
- `pnpm test:external-admin` installs tarballs, exercises eight admin
  configurations and checks Vite 8.1.0 limits of 11,700 bytes for the
  local counter, 12,000 for each shared counter and 13,500 for the example.
  See `test-results/external-admin.json` for source attribution and digests.
- `pnpm test:vite:state-hmr:e2e` checks the [opt-in development behavior](../packages/vite-plugin/README.md#experimental-tsx-state-preservation).
- `pnpm size` measures [package entry points](../.size-limit.mjs) separately
  with esbuild and Brotli. Those budgets are independent of application gzip.
