---
type: report
title: Production CSR bundle measurements
description: Gzip transfer size for local and imported TSX counters, a keyed table and the external admin with locally packed Fict packages.
owner: Fict maintainers
status: active
tags: [performance, bundle-size, validation]
---

# Production CSR bundle measurements

The three local counters fit in 10,000 gzip bytes each on Vite 7.3.8 and
8.4.6. With the admin's pinned Vite 8.1.0, they need about 11,400 bytes.
Moving the first counter into an imported module increases the Vite 7.3.8
entry from 9,541 to 23,767 bytes.

## Local package comparison

We installed the workspace tarballs from `a48c1799` and `04c9aa0a` in
separate consumers. Both sets use version `0.39.0` in their manifests.
The measurements below use Node 24.16.0 on macOS arm64, production mode,
the native compiler, default DOM output, `strictGuarantee: true` and a
disabled plugin cache. Each cell gives the earlier and later gzip byte
counts for the whole JavaScript entry.

| Entry                           |      Vite 7.3.8 |      Vite 8.1.0 |      Vite 8.4.6 |
| ------------------------------- | --------------: | --------------: | --------------: |
| Local function                  |  25,575 → 9,541 | 57,156 → 11,404 |  56,150 → 9,136 |
| Local arrow                     |  25,247 → 9,545 | 26,195 → 11,407 |  23,663 → 9,142 |
| Two buttons and a derived value |  25,637 → 9,609 | 57,227 → 11,461 |  56,220 → 9,212 |
| Imported counter                | 25,256 → 23,767 | 26,200 → 24,979 | 23,669 → 22,659 |
| `counter-basic` example         | 25,915 → 25,997 | 26,855 → 26,929 | 24,316 → 24,378 |
| Local keyed table               | 19,697 → 18,592 | 58,539 → 21,536 | 57,511 → 18,121 |
| Exported keyed table            | 32,480 → 32,065 | 58,949 → 33,185 | 57,922 → 30,619 |

The [local counters](../scripts/lib/csr-application.mjs) use public `render`,
local `$state` and inline click handlers. Every reference to each component
is a direct render root. The compiler can select an HTML template for both
a function declaration and a `const` arrow. The third example displays
`count` and `twice`, where `twice = count * 2`.

A direct state read can use a text binding when the initial value and all
writes produce text. A calculation also needs the existing proof that its
inputs stay scalar and cannot invoke user code during conversion. Uncertain
expressions keep general child insertion.

The imported example moves the first counter into a separate module with
a named export. A caller can also render that component inside SVG, so it
keeps the namespace fallback. The [repository example](../examples/counter-basic/src/main.tsx)
passes props between components and runs an effect. It grew by 82 gzip
bytes on Vite 7.3.8.

On Vite 8, checking for optional helpers at runtime kept the entire runtime
namespace reachable in the original local function benchmark. The plugin
now resolves those helpers against the actual runtime exports in client
application builds. Unverified providers keep the compatibility checks.
This accounts for much of the larger Vite 8 reduction.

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

| Admin variant | Output | Gzip at `a48c1799` | Gzip at `04c9aa0a` | Change |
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
for the counter and two for the table, excluding painting.

For native production compilation we measured median CPU time per transform
over 135 paired batches. The timings describe one machine. The release
checks cover size and behavior.

| Entry                           | `a48c1799` | `04c9aa0a` |
| ------------------------------- | ---------: | ---------: |
| Local function                  |   0.900 ms |   0.891 ms |
| Local arrow                     |   0.936 ms |   0.937 ms |
| Two buttons and a derived value |   1.116 ms |   1.136 ms |
| Local keyed table               |   8.694 ms |   8.659 ms |

## Reproduce the checks

After a workspace build, run the following commands.

- `pnpm test:csr-size` builds each TSX entry separately. It checks for one
  self-contained chunk from the built runtime and measures it with Node's
  default gzip settings. Chromium checks text node identity on clicks,
  10,000 rows, 1,000 updated labels, retained row identity after swapping
  and cleanup after clearing. The workspace Vite limits are 10,000 bytes
  for each local counter, 19,000 for the local table and 33,000 for the
  exported table. The imported counter and `counter-basic` check behavior
  and report sizes for comparison. All seven entries must produce identical
  JavaScript with `statePreservingHmr` enabled and disabled.
- `pnpm test:external-admin` installs tarballs, exercises the eight admin
  configurations and checks the same counter with the pinned Vite 8.1.0
  toolchain against an 11,700 byte limit.
- `pnpm test:vite:state-hmr:e2e` checks the [opt-in development behavior](../packages/vite-plugin/README.md#experimental-tsx-state-preservation).
- `pnpm size` measures the [package entry points](../.size-limit.mjs)
  separately with esbuild and Brotli. Keep these budgets independent of
  application transfer measurements.
