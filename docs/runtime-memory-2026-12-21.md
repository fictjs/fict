# Keyed table memory and CPU · December 21, 2026 UTC

Fict ranked **second for page memory** behind Solid in two runs of the
five-framework comparison. Its score was **1.13562** in the first run
and **1.15154** in a [replay from the archive](#reproduction-from-the-archive).
Those scores were **2.20%** and **1.18%** lower than Svelte 5’s.

Fict used less memory with 1,000 rows than Svelte 5 in all 40 groups.
Svelte 5 used less at startup in 39 groups. After five cycles the small
difference changed direction. The independent CPU rounds put Fict third
by equal-weight means and fourth by default weighted medians in each run.
All 14 CPU rounds met the **≤1.10** equal-weight target.

This is the local workspace at `388fe8b5c69597e2d0c6bf175536d3839e30bfc5`.
The control was `0232ad82d09eaf5bc5288830e190ff2e470e32f3`.
Both carry version 0.37.0. The [published packages](./runtime-benchmark.md#fict-0370-from-npm--2026-12-15)
and the [December 19 workspace](./runtime-memory-2026-12-19.md) have separate results.
The application source was identical for both Fict builds. Each score
compares one Fict build with Vue Vapor 3.6.0-rc.5, Solid 1.9.3,
Svelte 5.42.1 and React 19.0.0 with
`babel-plugin-react-compiler@19.0.0-beta-37ed2a7-20241206`.

## Page memory

The following tables cover the first run unless labeled otherwise.

Each memory reading in the table is the median of 60 independent page
measurements after garbage collection. Chrome reports whole-page memory via
`performance.measureUserAgentSpecificMemory()`. The third case creates
and clears 1,000 rows five times. We divide each column by its lowest
value and take the geometric mean of the three ratios. Lower is better.

| Framework      | Ready (MiB) | 1,000 rows (MiB) | After five cycles (MiB) | Memory score |
| -------------- | ----------: | ---------------: | ----------------------: | -----------: |
| Solid          |     0.60211 |          2.67074 |                 0.77852 |  **1.01511** |
| Fict           |     0.70963 |          2.55327 |                 0.96742 |  **1.13562** |
| Svelte 5       |     0.67452 |          2.85758 |                 0.97214 |  **1.16117** |
| Vue Vapor      |     0.76160 |          3.09062 |                 1.06764 |  **1.28052** |
| React Compiler |     1.16699 |          4.56796 |                 1.95785 |  **2.05830** |

Fict ranked third at startup, first with 1,000 rows and second after five cycles.
It placed second overall in **16 of 20** groups. The first ten and
last ten groups pooled separately gave **1.12874** (second)
and **1.15506** (second).

| Fict vs Svelte 5 | Relative difference | Paired 95% interval | Lower in |
| ---------------- | ------------------: | ------------------: | -------: |
| Ready            |              +5.20% |    +2.86% to +7.35% |     0/20 |
| 1,000 rows       |             −10.65% |  −10.94% to −10.44% |    20/20 |
| Five cycles      |              −0.49% |    −1.52% to +2.31% |     6/20 |
| Memory score     |              −2.20% |    −3.24% to −0.79% |    16/20 |

The 1,000-row result accounts for the overall lead. At startup Svelte 5
used less memory in every group. After five cycles the pooled medians
favor Fict by less than 0.005 MiB, but the interval spans zero. The
win counts compare group medians for each case and each group’s score
for the overall result. Pooling all pages can give a different ordering
from the majority of group results.

Each group measured three new pages per case and framework. Within each
set of five groups, every framework occupied each position once per case.
We used seed `20261220` to resample 20 groups with replacement 20,000
times. Each draw kept the cases and frameworks paired and recomputed
the pooled medians and score ratios. The intervals use the 2.5th and
97.5th percentiles. They describe variation on this machine. They do
not predict results on another browser or hardware platform.

### Change from the control

The primary run measured three pages per case and build. The control
ranked third for memory and the candidate ranked second.
We kept this direct comparison separate from the larger independent run.
The last two rows come from the V8 diagnostics below.

| Measure                       |  Control | Candidate |  Change |
| ----------------------------- | -------: | --------: | ------: |
| Primary memory score          |  1.23069 |   1.14458 |  −7.00% |
| Ready (MiB)                   |  0.72847 |   0.69946 |  −3.98% |
| 1,000 rows (MiB)              |  2.85697 |   2.55013 | −10.74% |
| After five cycles (MiB)       |  1.07536 |   0.96404 | −10.35% |
| Primary equal CPU score       | 1.073120 |  1.075543 |  +0.23% |
| Primary default CPU score     | 1.076165 |  1.075300 |  −0.08% |
| Heap bytes per extra row      |   805.20 |    561.09 | −30.32% |
| Heap bytes after 2,000 cycles |  1261542 |   1158114 |  −8.20% |

### Intermediate and final builds

| Finished (UTC) | Revision | Fict memory | Svelte 5 memory | Difference | Lower in | Equal CPU | Default CPU |
| -------------- | -------- | ----------: | --------------: | ---------: | -------: | --------: | ----------: |
| 2026-12-20     | 2e6dd56a |     1.12852 |         1.15190 |     −2.03% |    18/20 |  1.071897 |    1.076393 |
| 2026-12-21     | 388fe8b5 |     1.13562 |         1.16117 |     −2.20% |    16/20 |  1.062163 |    1.073387 |

The [earlier measurements](./benchmarks/runtime-memory-2026-12-20.tar.gz)
used an intermediate build. A follow-up test found that a cleanup which
disposed its own list and threw could cause error recovery to retain the
rows. Commit `3c93f99e` fixed that case. We repeated the full comparison
on the final code. The two runs use separate observations and share the
same reference builds.

## CPU

| Framework      | Primary equal | Repeat equal | Primary default | Repeat default |
| -------------- | ------------: | -----------: | --------------: | -------------: |
| Vue Vapor      |      1.014246 |     1.011828 |        1.012541 |       1.007933 |
| Solid          |      1.028526 |     1.033029 |        1.020718 |       1.023916 |
| Fict           |      1.075543 |     1.062163 |        1.075300 |       1.073387 |
| Svelte 5       |      1.097754 |     1.078891 |        1.064585 |       1.059055 |
| React Compiler |      1.689180 |     1.675492 |        1.438430 |       1.431309 |

Each job measures click to render 15 times, or 25 times for selection.
The primary rounds A and B reversed the order of all jobs. In each of
the five independent rounds, we rotated framework order so each
framework ran in each position once for each operation. We pooled the
samples for each operation before taking a mean or median.

The equal-weight score applies the same weight to each of the nine
means. The default score applies the [benchmark weights](https://github.com/krausest/js-framework-benchmark/blob/c821254606a2450de0d90f5c95042ab4ab862e0b/webdriver-ts-results/src/Common.ts#L351-L380)
to the medians. Both use a geometric mean of ratios to the fastest
framework per operation. We applied the 1.10 limit before rounding to
each equal-weight result below and to both pooled equal-weight results.

| Round     | Vue Vapor |    Solid | Svelte 5 |     Fict | React Compiler |
| --------- | --------: | -------: | -------: | -------: | -------------: |
| Primary A |  1.016263 | 1.035219 | 1.107198 | 1.073774 |       1.694830 |
| Primary B |  1.014527 | 1.024444 | 1.091172 | 1.079757 |       1.687809 |
| Repeat 1  |  1.011999 | 1.029423 | 1.081083 | 1.058268 |       1.666954 |
| Repeat 2  |  1.015098 | 1.024659 | 1.076699 | 1.063116 |       1.680856 |
| Repeat 3  |  1.010346 | 1.052353 | 1.083290 | 1.076932 |       1.677423 |
| Repeat 4  |  1.017666 | 1.046736 | 1.087927 | 1.067119 |       1.694089 |
| Repeat 5  |  1.018683 | 1.026936 | 1.081341 | 1.061026 |       1.683600 |

The highest average system CPU utilization during a single job was
35.4% in the primary CPU rounds and 31.2% in the repeats. We kept
all observations, including jobs that overlapped background activity.

### Independent operation medians

The slowdown column gives the CPU throttling factor from the benchmark.
The repeat includes 75 samples per framework per operation, or 125 for
selection.

| Median time (ms)       | Slowdown | Vue Vapor |  Solid | Svelte 5 |   Fict | React Compiler |
| ---------------------- | -------: | --------: | -----: | -------: | -----: | -------------: |
| Create 1,000           |       1× |     30.00 |  29.60 |    30.40 |  32.90 |          36.00 |
| Replace 1,000          |       1× |     33.70 |  33.90 |    35.00 |  37.00 |          42.40 |
| Update every tenth row |       4× |     17.50 |  17.60 |    18.40 |  18.50 |          24.00 |
| Select one row         |       4× |      5.40 |   6.60 |     8.50 |   6.30 |          12.50 |
| Swap two rows          |       4× |     20.60 |  20.60 |    21.30 |  20.00 |         137.60 |
| Remove one row         |       2× |     16.40 |  16.40 |    16.50 |  16.20 |          18.80 |
| Create 10,000          |       1× |    323.60 | 323.50 |   326.90 | 339.10 |         492.30 |
| Append 1,000           |       1× |     36.70 |  35.80 |    36.10 |  38.20 |          41.60 |
| Clear 1,000            |       4× |     14.10 |  15.60 |    16.10 |  15.90 |          25.10 |

### Direct CPU comparison

The primary medians include 30 samples per operation, or 50 for selection.
Creating 10,000 rows was 5.95 ms faster. Clearing 1,000 rows took
0.60 ms longer. Small differences can switch direction between runs.

| Case                   | Control (ms) | Candidate (ms) | Change |
| ---------------------- | -----------: | -------------: | -----: |
| Create 1,000           |        33.70 |          33.70 |  0.00% |
| Replace 1,000          |        37.10 |          37.05 | −0.13% |
| Update every tenth row |        20.50 |          20.25 | −1.22% |
| Select one row         |         7.00 |           6.90 | −1.43% |
| Swap two rows          |        22.20 |          22.25 | +0.23% |
| Remove one row         |        16.95 |          17.05 | +0.59% |
| Create 10,000          |       350.10 |         344.15 | −1.70% |
| Append 1,000           |        38.90 |          39.00 | +0.26% |
| Clear 1,000            |        16.20 |          16.80 | +3.70% |

## Heap after clearing rows

The following tests use `Runtime.getHeapUsage` after forced collection.
They measure the V8 JS heap separately from the page memory score. The
first six rows show medians from eight trials. The final rows use six
long-running trials with 1,000 rows per cycle.

| V8 heap bytes       |  Vue Vapor |      Solid |   Svelte 5 |      Fict | React Compiler |
| ------------------- | ---------: | ---------: | ---------: | --------: | -------------: |
| Ready               |    852,000 |    730,544 |    790,348 |   824,848 |      1,159,456 |
| 1,000 rows          |  2,191,714 |  1,795,442 |  1,973,428 | 1,664,616 |      3,589,902 |
| 10,000 rows         | 11,915,370 | 10,089,872 | 10,564,514 | 6,714,468 |     23,122,958 |
| Bytes per extra row |    1080.41 |     921.60 |     954.57 |    561.09 |        2170.34 |
| Back to 1,000       |  2,243,426 |  4,859,352 |  2,100,614 | 1,798,718 |      6,214,252 |
| Cleared             |  1,126,444 |    875,672 |  1,040,908 | 1,071,478 |      3,083,408 |
| 5 cycles            |  1,156,548 |    892,376 |  1,092,488 | 1,075,864 |      1,951,362 |
| 50 cycles           |  1,161,262 |    886,868 |  1,108,342 | 1,086,626 |      1,999,794 |
| 500 cycles          |  1,201,006 |    934,016 |  1,142,700 | 1,150,110 |      2,127,138 |
| 1,000 cycles        |  1,203,248 |    934,630 |  1,146,142 | 1,157,094 |      2,138,548 |
| 2,000 cycles        |  1,206,594 |    935,548 |  1,146,214 | 1,158,114 |      2,150,158 |
| Then idle for 3 s   |  1,206,682 |    935,636 |  1,146,302 | 1,158,202 |      2,150,246 |

The per-row estimate divides the difference between the 10,000-row and
1,000-row median heaps by 9,000. It includes application data. After
2,000 cycles Fict ranked third by JS heap, with **1,158,114 bytes**.
The difference was −4.02% versus Vue Vapor and +1.04%
versus Svelte 5. Fict reported 100 DOM nodes and
1 listener at both 1,000 and 2,000 cycles.

We also attached weak references to row elements, anchors, text nodes and
delegated callbacks. In five separate checks, all 52,000 Fict targets per
run were gone after idle collection. This check covers only those references. The [48 lifecycle experiments](./runtime-lifetime-2026-12-21.md)
cover reentrant teardown, cleanup lists, stores, cancelled work and pending
iterators separately.

## Transfer and package size

The benchmark records HTML and JavaScript transfer and first paint.
Each value is the median of five jobs. The score uses the same
normalization as memory with equal weight for each metric.

| Metric                     | Vue Vapor |  Solid | Svelte 5 |   Fict | React Compiler |
| -------------------------- | --------: | -----: | -------: | -----: | -------------: |
| Uncompressed (KiB)         |      53.3 |   11.5 |     26.6 |   46.9 |          183.0 |
| Brotli (KiB)               |      18.7 |    4.5 |      9.7 |   16.1 |           50.0 |
| First paint (ms)           |     116.8 |   74.4 |     82.1 |   87.8 |          287.9 |
| Size and first paint score |    3.1154 | 1.0000 |   1.7654 | 2.5823 |         8.8117 |

The following byte counts cover the application JavaScript alone.
Compared with the control, the candidate cut raw JS by
16.09% and Brotli JS by 13.31%.

| Fict application JS | Raw (B) | Gzip (B) | Brotli (B) |
| ------------------- | ------: | -------: | ---------: |
| 0232ad82            |  56,948 |   20,636 |     18,720 |
| 388fe8b5            |  47,784 |   17,946 |     16,229 |

The [package size checks](../.size-limit.mjs) bundle specific entry points
from the distributed builds. Synchronous memo grew by 66 bytes. All six
checks passed with unchanged limits.

| Entry point     | Control (B) | Candidate (B) | Change (B) | Budget (B) |
| --------------- | ----------: | ------------: | ---------: | ---------: |
| Full ESM        |      31,595 |        31,547 |        −48 |     32,100 |
| Full CommonJS   |      40,675 |        40,357 |       −318 |     43,000 |
| Async memo      |       7,399 |         7,338 |        −61 |      8,500 |
| Sync memo       |       2,665 |         2,731 |        +66 |      5,000 |
| Store and batch |       6,129 |         5,170 |       −959 |      8,000 |
| Resource        |      10,041 |         9,992 |        −49 |     12,000 |

## Reproduction from the archive

We restored the captured builds in a fresh checkout of the same benchmark
commit, installed the dependencies from its lockfiles and repeated all
681 jobs from 2026-12-21 03:54 to 2026-12-21 11:12 UTC. The machine, browser,
application hashes, job order and scoring rules were unchanged. The
replay used fresh pages and has [its own observations](./benchmarks/runtime-memory-replay-2026-12-21.tar.gz).
We kept it separate from the first run.

Fict again ranked second in the primary test and in the larger repeat.
Relative to the control, the candidate reduced memory at all three
stages. The two primary CPU scores increased by less than 1%.

| Replay primary measurement |  Control | Candidate |  Change |
| -------------------------- | -------: | --------: | ------: |
| Memory score               |  1.22096 |   1.12663 |  −7.73% |
| Ready (MiB)                |  0.73471 |   0.69647 |  −5.21% |
| 1,000 rows (MiB)           |  2.84046 |   2.56017 |  −9.87% |
| After five cycles (MiB)    |  1.08213 |   0.95188 | −12.04% |
| Equal CPU score            | 1.064703 |  1.072107 |  +0.70% |
| Default CPU score          | 1.072634 |  1.082364 |  +0.91% |

The following scores use the 20 memory groups and five independent CPU
rounds. Fict placed second in 15 of 20 memory groups and in each half
of the repeat when pooled separately.

| Framework      | Replay memory | Replay equal | Replay default |
| -------------- | ------------: | -----------: | -------------: |
| Solid          |       1.01525 |     1.035195 |       1.025432 |
| Fict           |       1.15154 |     1.068027 |       1.073654 |
| Svelte 5       |       1.16534 |     1.081711 |       1.054811 |
| Vue Vapor      |       1.28341 |     1.015469 |       1.011406 |
| React Compiler |       2.06342 |     1.673123 |       1.422516 |

| Replay framework | Ready (MiB) | 1,000 rows (MiB) | After five cycles (MiB) | Memory score |
| ---------------- | ----------: | ---------------: | ----------------------: | -----------: |
| Solid            |     0.60372 |          2.67392 |                 0.77741 |  **1.01525** |
| Fict             |     0.72357 |          2.55526 |                 0.99048 |  **1.15154** |
| Svelte 5         |     0.67758 |          2.86216 |                 0.97864 |  **1.16534** |
| Vue Vapor        |     0.76594 |          3.09274 |                 1.07022 |  **1.28341** |
| React Compiler   |     1.17252 |          4.58660 |                 1.95916 |  **2.06342** |

| Replay vs Svelte 5 | Relative difference | Paired 95% interval | Lower in |
| ------------------ | ------------------: | ------------------: | -------: |
| Ready              |              +6.79% |    +5.71% to +7.70% |     1/20 |
| 1,000 rows         |             −10.72% |  −10.97% to −10.47% |    20/20 |
| Five cycles        |              +1.21% |    −1.20% to +3.23% |     9/20 |
| Memory score       |              −1.18% |    −2.01% to −0.63% |    15/20 |

After five cycles the gap reversed and the interval still includes zero.
The clearest improvement over Svelte 5 was the footprint of a populated
table. Startup memory remains an opportunity for improvement.

Fict met the CPU limit in **7 of 7** individual rounds. Its pooled
equal-weight scores were 1.072107 for the primary pair and
1.068027 for the independent rounds.

| Replay round | Vue Vapor |    Solid | Svelte 5 |     Fict | React Compiler |
| ------------ | --------: | -------: | -------: | -------: | -------------: |
| Primary A    |  1.017521 | 1.026385 | 1.076436 | 1.087291 |       1.685536 |
| Primary B    |  1.012175 | 1.024159 | 1.077678 | 1.061457 |       1.665469 |
| Repeat 1     |  1.015446 | 1.030441 | 1.081425 | 1.071789 |       1.692685 |
| Repeat 2     |  1.019522 | 1.058593 | 1.100234 | 1.084351 |       1.673265 |
| Repeat 3     |  1.014538 | 1.029056 | 1.085647 | 1.059012 |       1.674754 |
| Repeat 4     |  1.027535 | 1.032174 | 1.072736 | 1.061944 |       1.669041 |
| Repeat 5     |  1.014543 | 1.041719 | 1.085936 | 1.081184 |       1.685163 |

The estimated heap per extra row fell from 805.26 to 560.88 bytes.
After 2,000 cycles Fict ranked third by V8 heap with 1,158,048
bytes, −3.82% versus Vue Vapor and +1.50% versus Svelte 5.
We repeated the page and V8 heap measurements, including the weak
reference checks. The separate source-level lifecycle experiments and
package sizes come from the first run.

## What changed

- Closed HTML templates can use direct paths, literal class outcomes and
  delegated getters. The generated code checks for each new internal helper
  and retains the original call for older runtimes. Dynamic values,
  hydration repairs and user callbacks still use their general paths.
- A list with increasing numeric keys can merge in order. Duplicates,
  mixed key types and reordering still use the full identity logic.
  Snapshot bindings store their first subscription inline. A delegated
  row handler gets its own callable when code first reads or uses it.
- Synchronous applications can omit unused memo, transition, resume and
  server paths from the production build. Unused work queues and registries
  no longer allocate at startup.
- Teardown revokes obsolete Suspense callbacks and fallback reset handles.
  A cancelled transport can keep its own promise pending without keeping
  the cache, readers and request arguments alive. A completed prefetch
  relinquishes its cleanup slot while its owner is still mounted. Removing
  a temporary subscriber preserves other readers of the same request.
- Cleanup lists shed excess capacity after mass cancellation, retaining
  the original order of live callbacks. Stores share proxy handlers
  while keeping bound method identity. Async iterators and transition
  requests detach cancelled consumers even if a promise never settles.

## Correctness and scope

Both Fict builds and the four references passed the keyed and CSP checks,
plus 15 interaction checks per build up to 11,000 rows. We also ran those
interactions in Chromium, Firefox and WebKit for four Fict combinations.
These covered the new compiler with its own runtime, the control runtime
and the published 0.37.0 runtime, plus the control compiler with the new
runtime.

The candidate passed the repository precommit checks, compiler release
verification, the SSR matrix, strict applications, bundler checks and E2E.
With forced GC and stress tests enabled, 2,297 runtime tests and 300
`fict` tests passed. Independent consumers exercised the locally packed
packages through ESM, CommonJS, browser resolution and TypeScript.

Keep the API package and runtime together when testing workspace builds.
Pairing the workspace `fict` package alone with the npm
`@fictjs/runtime@0.37.0` fails because that runtime lacks
`__fictCreateStoreTracker`. Both the control and candidate showed this
mismatch. The compiler compatibility tests above used matched sets of
API and runtime packages.

## Verify offline

Use Node 24 and `tar` at the repository root.

```sh
node scripts/runtime-memory-results.mjs --check-docs
node scripts/runtime-memory-results.mjs --replay --check-docs
node scripts/runtime-memory-results.mjs 2026-12-20
node scripts/runtime-memory-results.mjs 2026-12-19
tar -tzf docs/benchmarks/runtime-memory-2026-12-21.tar.gz
```

The verifier checks the [builds and observations](./benchmarks/runtime-memory-2026-12-21.tar.gz)
and [shared inputs](./benchmarks/runtime-npm-artifacts-2026-12-15.tar.gz).
For each run it uses 5,365 CPU readings, 954 page memory readings
and 90 size and first paint readings. It checks the paired intervals,
heap data, retained handles and package budgets separately. The archive
includes job order, system load, build hashes and compiler options. The
full Chrome traces stay outside the repository.

The original timed jobs ran from 2026-12-20 20:23 to 2026-12-21 03:43 UTC.
You can also check the [intermediate build](./benchmarks/runtime-memory-2026-12-20.tar.gz)
with the date argument shown above.

## Repeat the browser measurements

The pinned collector checks for an Apple M1 Max and Node 24.16.0. The
recorded runs used macOS 27.2.1 arm64 and Google Chrome 159.0.8154.108
installed at `/Applications/Google Chrome.app`. To run the captured builds,
start in the Fict checkout and use a fresh benchmark directory.

```sh
set -e
artifacts="$PWD/docs/benchmarks"
work=$(mktemp -d)
git clone --no-checkout https://github.com/krausest/js-framework-benchmark.git "$work/benchmark"
cd "$work/benchmark"
git checkout --detach c821254606a2450de0d90f5c95042ab4ab862e0b
tar -xzf "$artifacts/runtime-npm-artifacts-2026-12-15.tar.gz"
tar -xzf "$artifacts/runtime-memory-2026-12-21.tar.gz"
npm ci --legacy-peer-deps --ignore-scripts
(cd server && npm ci --ignore-scripts)
(cd webdriver-ts && npm ci --ignore-scripts)
(cd webdriver-ts-results && npm ci --ignore-scripts)
pwd
npm start
```

In a second terminal, start in the printed directory. Leave port 8080
available to the benchmark server. A full set of measurements can take
several hours and requires room for Chrome traces.

```sh
set -e
export B="$PWD"
export Q="$B/webdriver-ts/svelte-top"
export D="$Q/diagnostics"
cd "$Q"
mkdir "$D"
bash qualify.sh
set -- fict-control fict-main vue-vapor solid svelte react-compiler-hooks
TAG=steps R=8 STEPS="ready create large shrink clear 5" node cycles.mjs "$@"
DOM_TAG=weak R=5 node dom-weak.mjs fict-control fict-main vue-vapor
TAG=extended R=6 STEPS="ready 1 5 50 200 500 1000 2000 idle3000" node cycles.mjs "$@"
caffeinate -i node collect.mjs
node aggregate.mjs
../../server/node_modules/.bin/tsx --tsconfig ../../webdriver-ts-results/tsconfig.json cohorts.cts
node verify-traces.mjs
caffeinate -i node full-memory.mjs
caffeinate -i node balanced.mjs
cp verify-independent-cpu.mjs ../independent-cpu-svelte-top/verify.mjs
node ../independent-cpu-svelte-top/verify.mjs
```

Use `cohorts.json` for the two primary five-framework comparisons. The
independent groups are in `diagnostics/repeat-memory.json` and
`../independent-cpu-svelte-top/records.json`. The collector reads a compact
copy of its input manifest from `evidence/memory-2026-12-21/inputs.json`.
The packaged build metadata omits checkout-specific module paths.
