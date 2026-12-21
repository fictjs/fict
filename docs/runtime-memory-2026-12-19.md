# Page memory and CPU qualification · December 19, 2026 UTC

Fict moved from **fourth to third** for page memory. The primary score fell
from **1.46234 to 1.23065** (15.84%). In ten independent repeat groups, Fict
ranked third every time. All seven CPU rounds met the **≤1.10** equal-weight
target.

The two local builds were `180a801221adc88db331c92874b05e9a9ac9ec24`
(control) and `644502913244483bcde1ae849d8dd479a9bb3b09` (candidate). Both
carry the 0.37.0 package version. The [published 0.37.0 measurements](./runtime-benchmark.md#fict-0370-from-npm--2026-12-15)
are a separate experiment. We scored each workspace build against the same
four references, with five entries in each comparison.

## Page memory

The repeat used 30 measurements per framework per operation. Each group
contributed three independent pages. Framework order rotated through all
five positions and reversed in the second set of five groups.

| Framework      | Ready (MiB) | Create 1,000 (MiB) | Five create/clear cycles (MiB) | Memory score |
| :------------- | ----------: | -----------------: | -----------------------------: | -----------: |
| Solid          |     0.59751 |            2.67156 |                        0.77398 |      1.00000 |
| Svelte 5       |     0.67006 |            2.85490 |                        0.97870 |      1.14860 |
| Fict           |     0.75326 |            2.85966 |                        1.05434 |      1.22499 |
| Vue Vapor      |     0.76065 |            3.08855 |                        1.06765 |      1.26622 |
| React Compiler |     1.14228 |            4.57010 |                        1.95489 |      2.02143 |

Fict's repeat score was **3.26% lower than Vue Vapor's**. The largest
difference was after creating 1,000 rows (7.41% lower in the pooled sample,
lower in all ten groups). Fict used less memory at startup and after clearing
in eight groups each. Compared with Svelte 5, Fict was within 0.2% after
creating 1,000 rows, but used 12.4% more at startup and 7.7% more after clearing.

The primary run measured three pages per operation. In that run Fict went
from 0.89980 to 0.75952 MiB at startup, 3.33242 to 2.86318 MiB with 1,000
rows, and 1.29185 to 1.06166 MiB after clearing. Vue Vapor scored 1.26752.
The runner calls `performance.measureUserAgentSpecificMemory()` after garbage
collection. For each operation, divide the median by the lowest median,
then take the geometric mean across the three operations. Lower is better.

## CPU

| Framework      | Primary equal | Repeat equal | Primary default | Repeat default |
| :------------- | ------------: | -----------: | --------------: | -------------: |
| Vue Vapor      |       1.01403 |      1.01168 |         1.01086 |        1.01171 |
| Solid          |       1.02575 |      1.03747 |         1.01675 |        1.02331 |
| Fict           |       1.07492 |      1.06881 |         1.08109 |        1.07345 |
| Svelte 5       |       1.09031 |      1.09608 |         1.05865 |        1.06601 |
| React Compiler |       1.67698 |      1.68550 |         1.42063 |        1.43224 |

The control scored 1.07295 equal and 1.07868 default. The candidate retained
third place by equal-weight means and fourth by default weighted medians.
We normalized each operation to its fastest entry and used a geometric
mean of those ratios. Each round used 15 click-to-render samples for each
of nine operations, with 25 for selection. Pooled scores combine samples
before computing the per-operation means or medians.

The two primary rounds ran in opposite orders and scored **1.08873** and
**1.06344**. Nine jobs in the first round overlapped system CPU utilization
above 75%. We retained all samples and ran a separate check in which each
framework occupied each position once per operation. These five rounds
scored **1.07394, 1.06916, 1.06882, 1.06826 and 1.07085**. System CPU
utilization averaged at most 25% during any one of the 225 repeat jobs.

## Retention, delivery and correctness

- The production compiler shares readers for proven immutable row snapshots.
  Live inputs and event registrations stay local to each row. The runtime
  reuses effect nodes for cleanup and reserves sibling links for ownership.
- In eight separate forced-GC trials, the JS heap increment per row fell
  from 1,151 to 805 bytes. This estimate divides the difference between
  the 10,000-row and 1,000-row median heaps by 9,000 and includes application data.
- Across three stress runs, the median heap after 2,000 create/clear cycles
  fell from 1,486,664 to 1,267,332 bytes. Vue Vapor retained 1,202,000 bytes.
  In each of five weak-reference checks, none of the 52,000 tracked nodes and
  callbacks were still live after idle collection. These diagnostics do not
  enter the page memory score.
- Application JS fell from 88,457 to 56,948 bytes and from 27,593 to 18,720
  bytes with Brotli. The full package grew from 31,199 to 31,595 bytes for
  ESM and from 39,792 to 40,675 bytes for CJS under the repository's
  [size checks](../.size-limit.mjs). All six sizes remained within budget.
- Both Fict builds and all four references passed keyed, CSP and 15 model
  checks up to 11,000 rows. The candidate also passed the runtime stress
  suite, compiler release checks, SSR matrix, strict applications and E2E.
  Cross-version checks covered the previous compiler with the new runtime
  and the new compiler with the previous runtime in Chromium, Firefox and WebKit.

## Verify offline

Run these commands at the repository root with Node 24 and `tar`.

```sh
node scripts/runtime-memory-results.mjs 2026-12-19
tar -tzf docs/benchmarks/runtime-memory-2026-12-19.tar.gz
```

The checker verifies the [captured Fict builds and observations](./benchmarks/runtime-memory-2026-12-19.tar.gz)
and [shared benchmark inputs](./benchmarks/runtime-npm-artifacts-2026-12-15.tar.gz).
It recomputes scores from 5,365 CPU and 504 memory readings and checks the
targets before rounding. The archive stores the ordered jobs, system load,
compiler options, build hashes, heap probes and package sizes under
`evidence/memory-2026-12-19/`. It omits the much larger Chrome traces.

The runner was [js-framework-benchmark at c8212546](https://github.com/krausest/js-framework-benchmark/tree/c821254606a2450de0d90f5c95042ab4ab862e0b)
on an Apple M1 Max, macOS 27.2.1 arm64, Node 24.16.0 and Chrome
159.0.8154.108. Both Fict builds used the same TSX, Vite 7.3.8,
`dev: false` and `strictGuarantee: true`, with zero diagnostics. The four
references were Vue Vapor 3.6.0-rc.5, Solid 1.9.3, Svelte 5.42.1 and React
19.0.0 with babel-plugin-react-compiler 19.0.0-beta-37ed2a7-20241206.
