---
type: report
title: Production CSR bundle measurements
description: Gzip transfer size for a TSX counter, a keyed table and the external admin with locally packed Fict packages.
owner: Fict maintainers
status: active
tags: [performance, bundle-size, validation]
---

# Production CSR bundle measurements

The compiled counter fits in 10,000 gzip bytes on Vite 7.3.8 and 8.4.6.
The admin's pinned Vite 8.1.0 build needs 11,404 bytes. A table, an
exported component and an application with resources use more runtime code.

## Local package comparison

We installed the workspace tarballs from `a48c1799` and `2797745c` in
separate consumers. Both sets use version `0.39.0` in their manifests.
The measurements below use Node 24.16.0 on macOS arm64, production mode,
the native compiler, default DOM output, `strictGuarantee: true` and a
disabled plugin cache. Each cell gives the earlier and later gzip byte
counts for the whole JavaScript entry.

| Vite  |         Counter | Local keyed table | Exported keyed table |
| ----- | --------------: | ----------------: | -------------------: |
| 7.3.8 |  25,575 → 9,541 |   19,697 → 18,592 |      32,480 → 32,065 |
| 8.1.0 | 57,156 → 11,404 |   58,539 → 21,536 |      58,949 → 33,185 |
| 8.4.6 |  56,150 → 9,136 |   57,511 → 18,121 |      57,922 → 30,619 |

The [counter](../scripts/lib/csr-application.mjs) uses public `render`,
local `$state`, a click handler and a direct JSX text child. The compiler
can emit a text binding when the initializer and all writes produce text.
It keeps general child insertion when a write can produce a different kind
of child. A local HTML root can also use a smaller event binding.

On Vite 8 the earlier namespace probes kept the entire runtime namespace
reachable. The plugin now resolves optional helpers against the actual
runtime exports in client application builds. Unverified providers keep
the compatibility checks. This accounts for much of the larger Vite 8
reduction.

The [keyed table](../scripts/fixtures/runtime-benchmark/main.tsx) has a
default export. The local variant drops only `export default App`. An
exported component can be mounted in another namespace and needs a more
general rendering path. The local table still exceeds 16,000 gzip bytes.

## External admin

The [pinned admin](./v1-rc-real-world-validation.md#1-admin-application-checks)
at `79e17591` uses Vite 8.1.0, Rolldown 1.1.3 and TypeScript 6.0.3. The
table sums individually gzipped production JavaScript assets. The default
DOM build still exceeds 35,000 bytes. Its resource handling, list rendering
and dynamic child paths remain reachable.

| Admin variant | Output | Gzip at `a48c1799` | Gzip at `2797745c` | Change |
| ------------- | ------ | -----------------: | -----------------: | -----: |
| Original      | DOM    |             42,158 |             42,228 |    +70 |
| Original      | VNode  |             35,029 |             35,084 |    +55 |
| Natural       | DOM    |             40,240 |             40,330 |    +90 |
| Natural       | VNode  |             33,270 |             33,337 |    +67 |

## Local timing checks

In Chromium 145.0.7632.6, the median time for 5,000 programmatic counter
clicks fell from 17.5 to 14.3 ms on Vite 7.3.8 and from 18.5 to 15.45 ms
on Vite 8.4.6. Creating 10,000 keyed rows took 46.8 and 46.85 ms on Vite
7.3.8, and 47.2 and 47.8 ms on Vite 8.4.6. We saw no consistent improvement
for row creation.

These local checks used 64 paired runs after warmup with alternating order
and seeded row data. They measured script time through one microtask turn
for the counter and two for the table, excluding painting. Native production compilation cost a little more
CPU time. Across 45 paired batches the median per transform rose from 0.687
to 0.705 ms for the counter and from 8.018 to 8.131 ms for the local table.
The timings are observations on one machine. Only the size and behavior
checks below are release gates.

## Reproduce the checks

After a workspace build, run the following commands.

- `pnpm test:csr-size` builds each TSX entry separately. It checks for one
  self-contained chunk from the built runtime and measures it with Node's
  default gzip settings. Chromium checks text node identity on clicks,
  10,000 rows, 1,000 updated labels, retained row identity after swapping
  and cleanup after clearing. The limits are 10,000, 19,000 and 33,000
  bytes respectively for the three columns above on the workspace Vite.
- `pnpm test:external-admin` installs tarballs, exercises the eight admin
  configurations and checks the same counter with the pinned Vite 8.1.0
  toolchain against an 11,700 byte limit.
- `pnpm test:vite:state-hmr:e2e` checks the [opt-in development behavior](../packages/vite-plugin/README.md#experimental-tsx-state-preservation).
  Both counter size checks also compare production output byte for byte
  with state preservation enabled and disabled.
- `pnpm size` measures the [package entry points](../.size-limit.mjs)
  separately with esbuild and Brotli. Keep these budgets independent of
  application transfer measurements.
