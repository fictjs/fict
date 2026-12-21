# Runtime performance and correctness checks

The [December 21 workspace results](./runtime-memory-2026-12-21.md)
compare `388fe8b5` with `0232ad82` and the same four
reference frameworks. With 20 independent groups Fict ranked second
for page memory (**1.13562**). Across five repeat CPU rounds it scored
**1.062163** with equal weights and **1.073387** with default weights.
A [fresh installation of the archived builds](./runtime-memory-2026-12-21.md#reproduction-from-the-archive)
also ranked Fict second for page memory (**1.15154**). All 14 CPU rounds
across the two runs passed the equal-weight limit of 1.10.

See the [lifecycle tests](./runtime-lifetime-2026-12-21.md) for cleanup and retention,
the [archived observations](./benchmarks/runtime-memory-2026-12-21.tar.gz)
for offline verification and the [December 19 results](./runtime-memory-2026-12-19.md)
for the previous comparison. The older runs below use earlier builds.

<!-- runtime-benchmark:start -->

## Fict workspace · 2026-12-16

On the same keyed table, the workspace build cut weighted click-to-render
time by **7.5%** compared with a fresh run of the 0.37.0 baseline. Clearing
1,000 rows showed the largest relative improvement. Creating 10,000 rows
showed the largest absolute improvement. With 1,000 rows mounted, whole-page
memory fell by **34.3%**.

[Five-framework median times](../README.md#performance) ·
[Samples, commands and hashes](./benchmarks/runtime-workspace-2026-12-16.json) ·
[Workspace artifacts](./benchmarks/runtime-workspace-artifacts-2026-12-16.tar.gz) ·
[Reproduction](#reproduce-the-workspace-comparison)

### Build identity and controls

Vue Vapor 3.6.0-rc.5 · Solid 1.9.3 · Svelte 5.42.1 · Fict workspace `988ff419` · React 19.0.0 with babel-plugin-react-compiler 19.0.0-beta-37ed2a7-20241206.

- **Workspace** uses the compiler and runtime from [`988ff419`](https://github.com/fictjs/fict/tree/988ff419a110d34b413a1a79937630fda4a63128). Both Fict entries still carry the package version `0.37.0` in the harness. The Git revision and bundle hash distinguish them.
- **Baseline** uses [`5ffc9308`](https://github.com/fictjs/fict/tree/5ffc9308848be5edf7469b872ad5df47a2107271). Its compiler output and production JavaScript match the [December 15 npm build](#fict-0370-from-npm--2026-12-15) byte for byte. The changes below use December 16 measurements for both builds.
- Both used the same HTML, TSX, Vite 7.3.8, native production compilation with `strictGuarantee: true` and zero diagnostics. The four reference bundles, CSS and benchmark runner matched the [shared snapshot](./benchmarks/runtime-npm-artifacts-2026-12-15.tar.gz) at js-framework-benchmark [`c8212546`](https://github.com/krausest/js-framework-benchmark/tree/c821254606a2450de0d90f5c95042ab4ab862e0b). Every served JavaScript bundle matched its recorded hash.
- The runs used an Apple M1 Max, macOS 27.2.1 arm64, Node 24.16.0, Puppeteer and headless Chrome 159.0.8154.59 at 1280 × 800. The runner applied 4× CPU slowdown for partial update, selection, swap and clear, 2× for removal and none for the other cases.
- Both Fict builds and all four references passed the upstream keyed and CSP checks. Each passed 15 model checks through 11,000 rows, covering text, order, selection, node identity and removal.

### Comparing the two Fict builds

We scored each Fict build separately using the same measurements from the
four reference frameworks. For each operation, we divided the result by
the fastest of the five entries, then took the geometric mean of those
ratios. The direct change column compares workspace to baseline for each
operation before aggregation. It can differ from the change in scores
when the fastest entry changes. Lower is better throughout.

| Summary                  | Baseline score | Workspace score | Direct change |
| :----------------------- | -------------: | --------------: | ------------: |
| CPU · weighted medians   |       1.167103 |        1.080493 |         -7.5% |
| CPU · equal-weight means |       1.150835 |        1.065656 |         -7.5% |
| Page memory              |       1.809012 |        1.537190 |        -15.0% |
| Size and first paint     |       5.328692 |        4.836874 |         -9.2% |

The two rounds ran serially with no overlapping builds, tests or profiles.
Round A visited cases 01–09, running the workspace, baseline, React Compiler,
Solid, Svelte and Vue Vapor in turn for each case. Round B reversed both
orders. Each invocation sampled 15 fresh pages, or 25 for selection. The run
retained all 1,740 CPU samples. Each five-framework comparison uses 1,450,
including the same 1,160 reference observations.

| Median total (ms)               | 0.37.0 baseline | Workspace | Change | 95% resampling interval |
| :------------------------------ | --------------: | --------: | -----: | ----------------------: |
| Create rows (1k)                |           35.90 |     32.55 |  -9.3% |         -10.0% to -8.7% |
| Replace all rows (1k)           |           41.80 |     38.05 |  -9.0% |          -9.8% to -8.1% |
| Partial update (every 10th row) |           19.00 |     18.40 |  -3.2% |          -6.3% to -2.1% |
| Select row                      |            6.00 |      5.75 |  -4.2% |          -9.7% to +2.5% |
| Swap rows                       |           21.25 |     20.10 |  -5.4% |          -8.0% to -4.3% |
| Remove row                      |           16.65 |     16.00 |  -3.9% |          -5.7% to -1.8% |
| Create many rows (10k)          |          366.70 |    341.85 |  -6.8% |          -7.2% to -6.5% |
| Append rows (1k to 1k)          |           41.50 |     39.20 |  -5.5% |          -6.6% to -5.0% |
| Clear rows (1k)                 |           19.10 |     15.65 | -18.1% |        -18.9% to -16.0% |

For the weighted CPU change, the 95% resampling interval was **-8.1% to -7.1%**.
Both rounds showed lower medians in all nine operations. The interval for
selection crossed zero, so the size and direction of that gain are uncertain.
The intervals use 10,000 resamples with replacement within each operation,
round and build, pooling the two rounds after resampling. They describe
variation in this run on this machine, with no multiple-comparison correction.

### Five-framework CPU scores

The default score applies the [results UI weights](https://github.com/krausest/js-framework-benchmark/blob/c821254606a2450de0d90f5c95042ab4ab862e0b/webdriver-ts-results/src/Common.ts#L351-L380)
to the per-case medians. Fict's target gives each arithmetic mean equal
weight. The workspace passed the unrounded **≤1.10** target in round A
(**1.070432**), round B (**1.061534**) and the pooled sample (**1.065656**).
The workspace placed fourth on the default score and third on equal-weight
means in both rounds. The tables below use the workspace for Fict.

| CPU score                   | Vue Vapor |    Solid | Svelte 5 |     Fict | React Compiler |
| :-------------------------- | --------: | -------: | -------: | -------: | -------------: |
| A · weighted medians        |  1.012432 | 1.029476 | 1.064746 | 1.085817 |       1.443586 |
| A · equal-weight means      |  1.009132 | 1.024738 | 1.077235 | 1.070432 |       1.685934 |
| B · weighted medians        |  1.004145 | 1.021722 | 1.059757 | 1.076162 |       1.426400 |
| B · equal-weight means      |  1.004731 | 1.024440 | 1.072034 | 1.061534 |       1.679949 |
| Pooled · weighted medians   |  1.006919 | 1.024278 | 1.060420 | 1.080493 |       1.433352 |
| Pooled · equal-weight means |  1.006611 | 1.024253 | 1.074290 | 1.065656 |       1.682401 |

Pooling combines the samples for each operation before computing the
mean or median. See the [median table](../README.md#performance) for the
default calculation. These means show the inputs to Fict's target.

| Mean total time (ms)            | Vue Vapor |  Solid | Svelte 5 |   Fict | React Compiler |
| :------------------------------ | --------: | -----: | -------: | -----: | -------------: |
| Create rows (1k)                |     30.16 |  29.89 |    30.53 |  32.61 |          36.11 |
| Replace all rows (1k)           |     33.93 |  34.07 |    35.30 |  37.99 |          42.44 |
| Partial update (every 10th row) |     16.84 |  17.13 |    17.58 |  18.23 |          23.59 |
| Select row                      |      6.02 |   6.59 |     8.46 |   6.26 |          12.60 |
| Swap rows                       |     20.18 |  20.11 |    20.73 |  20.06 |         135.97 |
| Remove row                      |     16.23 |  16.22 |    16.40 |  16.02 |          18.53 |
| Create many rows (10k)          |    324.37 | 322.71 |   330.60 | 341.67 |         492.72 |
| Append rows (1k to 1k)          |     36.59 |  35.64 |    36.06 |  39.02 |          41.40 |
| Clear rows (1k)                 |     14.26 |  15.60 |    15.91 |  15.87 |          25.00 |
| **Equal-weight score (means)**  |    1.0066 | 1.0243 |   1.0743 | 1.0657 |         1.6824 |

### Script and paint in the workspace

Relative to the same-run baseline, weighted script time changed by **-28.8%**
and paint time by **+0.4%**. When creating 10,000 rows, Fict's median script
time fell from 71.75 ms to 51.20 ms and paint time went from 285.10 ms to
280.40 ms. The script gap to Solid was still 20.80 ms. The driver measures
separate trace intervals, so script and paint need not add up to the total.

| Median time (ms)                | Fict script | Solid script | Fict paint | Solid paint |
| :------------------------------ | ----------: | -----------: | ---------: | ----------: |
| Create rows (1k)                |        6.10 |         3.60 |      25.60 |       25.70 |
| Replace all rows (1k)           |       10.90 |         6.80 |      26.20 |       26.50 |
| Partial update (every 10th row) |        2.00 |         1.50 |      14.15 |       13.70 |
| Select row                      |        1.00 |         1.25 |       3.60 |        3.60 |
| Swap rows                       |        1.20 |         1.70 |      17.00 |       16.50 |
| Remove row                      |        0.70 |         0.60 |      14.25 |       14.35 |
| Create many rows (10k)          |       51.20 |        30.40 |     280.40 |      282.30 |
| Append rows (1k to 1k)          |        7.30 |         3.80 |      30.40 |       30.60 |
| Clear rows (1k)                 |       12.20 |        12.00 |       1.95 |        1.70 |

### Workspace page memory

Each cell is the median of three measurements after forced garbage collection.
The harness calls `performance.measureUserAgentSpecificMemory()` and divides
bytes by 1,048,576. The workspace used less memory with 1,000 rows mounted
than React Compiler and more than the other three references.

| Page memory                          | Vue Vapor |  Solid | Svelte 5 |   Fict | React Compiler |
| :----------------------------------- | --------: | -----: | -------: | -----: | -------------: |
| Ready (MiB)                          |     0.768 |  0.604 |    0.678 |  0.910 |          1.175 |
| After creating 1k rows (MiB)         |     3.094 |  2.680 |    2.857 |  3.739 |          4.593 |
| After five create/clear cycles (MiB) |     1.067 |  0.780 |    0.984 |  1.347 |          1.960 |
| **Memory score**                     |    1.2617 | 1.0000 |   1.1473 | 1.5372 |         2.0316 |

### Workspace transfer and first paint

Five runs rotated the starting framework. The harness counts HTML and
JavaScript, excluding shared CSS and headers. The server uses Brotli for
responses of at least 1,024 bytes. First paint includes local compression
and browser scheduling. Both the memory score and the combined size and
first paint score give their three median ratios equal weight.

| Size and first paint           | Vue Vapor |  Solid | Svelte 5 |   Fict | React Compiler |
| :----------------------------- | --------: | -----: | -------: | -----: | -------------: |
| Uncompressed (KiB)             |      53.3 |   11.5 |     26.6 |   87.3 |          183.0 |
| Brotli (KiB)                   |      18.7 |    4.5 |      9.7 |   27.4 |           50.0 |
| First paint (ms)               |     104.8 |   59.8 |     69.2 |  146.4 |          266.4 |
| **Size and first paint score** |    3.2318 | 1.0000 |   1.7936 | 4.8369 |         9.2352 |

The two Fict builds contributed 18 of the 54 page-memory observations and
30 of the 90 size and first paint observations. These small samples describe
the local run.

| Page measurements                    | 0.37.0 baseline | Workspace | Change |
| :----------------------------------- | --------------: | --------: | -----: |
| Ready (MiB)                          |           0.945 |     0.910 |  -3.7% |
| After creating 1k rows (MiB)         |           5.687 |     3.739 | -34.3% |
| After five create/clear cycles (MiB) |           1.390 |     1.347 |  -3.1% |
| Uncompressed (KiB)                   |            98.5 |      87.3 | -11.4% |
| Brotli (KiB)                         |            29.6 |      27.4 |  -7.4% |
| First paint (ms)                     |           160.6 |     146.4 |  -8.8% |

### JavaScript heap after list updates

A separate Chrome diagnostic took **one** reading per stage and build.
After each operation it waited for two frames, forced GC twice through the
Chrome DevTools Protocol and read `Runtime.getHeapUsage().usedSize`. The
table uses decimal MB and measures live JS heap. The whole-page numbers
above use a different API and unit.

| JS heap after GC (MB)    | 0.37.0 baseline | Workspace | Change |
| :----------------------- | --------------: | --------: | -----: |
| Create 1k rows           |           5.985 |     3.954 | -33.9% |
| Replace 1k rows          |           7.031 |     4.018 | -42.9% |
| Create 10k rows          |          38.732 |    18.341 | -52.6% |
| Replace 10k rows with 1k |          16.033 |     4.095 | -74.5% |
| Clear again              |           2.934 |     2.459 | -16.2% |

After replacing 10,000 rows with 1,000, Chrome counted 111,109 DOM nodes
in the baseline context and 11,109 in the workspace context. The latter
matches the count immediately after creating 1,000 rows. This diagnostic
helps identify retained rows. A single snapshot cannot establish the
absence of leaks.

### JavaScript and package sizes

The first table isolates the application JavaScript file. The second measures
different imports using the repository's [size-limit configuration](../.size-limit.mjs).
The workspace passed all six limits. The store and batching check was new, so
there is no matching baseline measurement for that import.

| Application JS only (bytes) | 0.37.0 baseline | Workspace | Change |
| :-------------------------- | --------------: | --------: | -----: |
| Uncompressed                |         100,567 |    89,067 | -11.4% |
| Brotli                      |          30,053 |    27,796 |  -7.5% |
| gzip                        |          33,635 |    30,746 |  -8.6% |

| Package import (Brotli bytes) | 0.37.0 baseline | Workspace | Change | Current limit |
| :---------------------------- | --------------: | --------: | -----: | ------------: |
| Full entry (ESM)              |          31,858 |    31,401 |  -1.4% |        32,100 |
| Full entry (CJS)              |          48,897 |    42,058 | -14.0% |        43,000 |
| async memo (ESM)              |           7,884 |     7,533 |  -4.5% |         8,500 |
| sync memo (ESM)               |           3,431 |     2,909 | -15.2% |         5,000 |
| store and batching (ESM)      |               — |     6,615 |      — |         8,000 |
| resource (ESM)                |          27,524 |    10,231 | -62.8% |        12,000 |

The workspace separates client rendering from hydration and resumable host
setup so bundlers can discard unused code.

### Trade-offs outside the browser benchmark

The runtime releases `$store` property observers when the last subscriber
leaves. In a Node test, disposing an effect that watched 40,000 keys took
longer, but left much less heap in use. Repeatedly creating an effect,
reading the same ten keys and disposing it immediately also took longer.
Applications with many short-lived subscriptions should measure that pattern.

| Separate Node diagnostics                  | 0.37.0 baseline | Workspace |  Change |
| :----------------------------------------- | --------------: | --------: | ------: |
| Observe 40k keys (ms)                      |           46.42 |     48.48 |   +4.4% |
| Dispose the effect (ms)                    |            2.83 |      8.28 | +192.4% |
| Heap increase while observing (MB)         |          36.902 |    26.854 |  -27.2% |
| Heap increase after disposal (MB)          |          27.313 |     0.240 |  -99.1% |
| 20k subscribe/dispose cycles, 10 keys (ms) |           18.09 |     23.92 |  +32.2% |
| Full internal entry (Brotli bytes)         |          43,941 |    46,253 |   +5.3% |

These times and heap deltas are medians of eight runs per build, alternating
the build order. The heap deltas use Node's `heapUsed` after two forced
collections, relative to the same store before the first read. The last row
measures the entire internal entry bundled with esbuild, including helpers
that an application can usually discard. None of these measurements enter
the five-framework scores.

<!-- runtime-benchmark:end -->

### Reproduce the workspace comparison

**Verify the recorded run offline** from the Fict repository root with Node
and `tar`. The checker recomputes both five-framework groups, checks the
unrounded target, compares the 5,220 durations to the extracted trace times,
validates both archive digests and checks the documentation tables. It runs
in `pnpm test:review-regressions`. Use `--write-tables` to regenerate the
marked tables with the repository's installed Prettier.

```sh
node scripts/runtime-benchmark-report.mjs --check-readme
```

**Retime the captured production files** on macOS arm64 with Chrome at
`/Applications/Google Chrome.app`. The December 15 archive supplies the
reference implementations, locks, CSS and compiled harness. The December 16
archive adds the two Fict builds, checks and collector. These commands use
a fresh checkout and leave the archived results untouched.

```sh
set -e
artifacts="$PWD/docs/benchmarks"
work=$(mktemp -d)
git clone --no-checkout https://github.com/krausest/js-framework-benchmark.git "$work/benchmark"
cd "$work/benchmark"
git checkout --detach c821254606a2450de0d90f5c95042ab4ab862e0b
tar -xzf "$artifacts/runtime-npm-artifacts-2026-12-15.tar.gz"
tar -xzf "$artifacts/runtime-workspace-artifacts-2026-12-16.tar.gz"
npm ci --legacy-peer-deps --ignore-scripts
(cd server && npm ci --ignore-scripts)
(cd webdriver-ts && npm ci --ignore-scripts)
(cd webdriver-ts-results && npm ci --ignore-scripts)
pwd
npm start
```

In a second terminal, start at the benchmark directory printed by `pwd`.
The collector checks the frozen files and the JavaScript served on port 8080
before timing. The last command validates each group against the benchmark
results UI and writes `cohorts.json`. Read `workspace` and `baseline` there for
the two five-framework comparisons.

```sh
set -e
cd webdriver-ts/compare
bash qualify.sh
caffeinate -i node collect.mjs
node aggregate.mjs
node verify-traces.mjs
../../server/node_modules/.bin/tsx --tsconfig ../../webdriver-ts-results/tsconfig.json cohorts.cts
```

The archive keeps the original build and collection scripts under
`evidence/workspace/`. The replay scripts in `webdriver-ts/compare/` check
the captured builds directly, without requiring the original native binaries.
`evidence/workspace/trace-checks.json` contains each trace digest and the three
unrounded intervals. The original Chrome traces remain local. To reproduce
the resampling intervals with Python 3, run
`python3 evidence/workspace/bootstrap.py` from the benchmark root.

To rerun the separate Node tests, start at the restored benchmark root.
`exact0` identifies the baseline and `final` identifies the workspace.
The commands write fresh `recheck-*.json` files beside the captured data.

```sh
(
  cd evidence/workspace/diagnostics || exit 1
  export P="$PWD"
  ROUNDS=8 COUNT=40000 node storerun.mjs recheck public all exact0 final
  R=8 W=pub10 N=200000 T=recheck node key-run.mjs exact0 final
)
```

**Optional source rebuild**. In the restored benchmark checkout, run
`(cd frameworks/keyed/fict && npm ci --ignore-scripts)` to install the locked
Vite build tool. Set `B` to the absolute benchmark root and start from a
clean Fict checkout at the revision to verify. For `988ff419` use
`fict-rebuilt-after`. For `5ffc9308` use `fict-rebuilt-before`. The script
compares the source, compiler output and bundled JS against the snapshot.

```sh
set -e
pnpm install --frozen-lockfile
pnpm build:compiler:native-host
pnpm --filter @fictjs/runtime build
pnpm --filter fict build
B="$B" node "$B/webdriver-ts/compare/rebuild.mjs" fict-rebuilt-after
```

<!-- runtime-benchmark-npm:start -->

## Fict 0.37.0 from npm · 2026-12-15

This local [js-framework-benchmark](https://github.com/krausest/js-framework-benchmark/tree/c821254606a2450de0d90f5c95042ab4ab862e0b)
run compares five keyed production builds. Fict finished fourth on CPU in both
rounds. Its strongest result was row selection, second at 6.60 ms in the
pooled sample. The largest relative gap to the fastest implementation was
clearing 1,000 rows (20.50 ms for Fict and 15.60 ms for Vue Vapor).

[Samples, commands and build identities](./benchmarks/runtime-npm-2026-12-15.json) ·
[Source and artifact snapshot](./benchmarks/runtime-npm-artifacts-2026-12-15.tar.gz)

### Builds and environment

Vue Vapor 3.6.0-rc.5 · Solid 1.9.3 · Svelte 5.42.1 · Fict 0.37.0 · React 19.0.0 with babel-plugin-react-compiler 19.0.0-beta-37ed2a7-20241206.

The benchmark checkout was at `c8212546` with a local addition under
`frameworks/keyed/fict`. The four existing entries used their own lockfiles.
The Fict entry used npm packages `fict`, `@fictjs/runtime`, `@fictjs/vite-plugin`,
`@fictjs/compiler` and `@fictjs/compiler-darwin-arm64` at 0.37.0. The native
manifest identifies [source revision cf8ce1b2](https://github.com/fictjs/fict/tree/cf8ce1b285f6d77dccd25596090a6e4fa1d35671).
Vite 7.3.8 built the entry with `strictGuarantee: true` and zero compiler
diagnostics. The [workspace workflow](#setup-and-validation) builds a separate
`keyed/fict-local` entry for development.

- Apple M1 Max, 64 GB, macOS 27.2.1 arm64, Node 24.16.0 and npm 11.18.0.
- Headless Chrome 159.0.8154.59, 1280 × 800 viewport, default Puppeteer driver.
- The driver applies 4× CPU slowdown to partial update, selection, swap and
  clear, 2× to removal and no slowdown to the remaining operations. These
  settings come from the runner code, including where older case IDs differ.
- All entries passed the upstream HTML/keyed and CSP checks. Each also passed
  15 checks against the same row model through 11,000 rows. They cover text,
  selection, ordering, retained node identity and removal. The model checker
  uses the repository test with the five entry names and checkout path adjusted.

### CPU results

| Median total time (ms)          | Vue Vapor |  Solid | Svelte 5 |   Fict | React Compiler |
| :------------------------------ | --------: | -----: | -------: | -----: | -------------: |
| Create rows (1k)                |     30.90 |  30.70 |    31.35 |  37.10 |          37.15 |
| Replace all rows (1k)           |     34.80 |  34.55 |    35.60 |  43.05 |          43.85 |
| Partial update (every 10th row) |     19.30 |  18.90 |    20.15 |  21.35 |          25.90 |
| Select row                      |      5.95 |   6.80 |     9.50 |   6.60 |          13.90 |
| Swap rows                       |     23.00 |  22.90 |    23.55 |  23.55 |         145.25 |
| Remove row                      |     17.45 |  17.20 |    17.40 |  17.70 |          19.75 |
| Create many rows (10k)          |    329.70 | 328.35 |   333.85 | 371.75 |         500.50 |
| Append rows (1k to 1k)          |     37.80 |  36.45 |    36.80 |  43.45 |          42.80 |
| Clear rows (1k)                 |     15.60 |  16.80 |    17.70 |  20.50 |          26.10 |
| **Weighted score (medians)**    |     1.012 |  1.014 |    1.058 |  1.165 |          1.420 |
| **Equal-weight score (means)**  |     1.007 |  1.024 |    1.082 |  1.143 |          1.672 |

Round A ran cases 01–09 in order, each with Fict, React Compiler, Solid,
Svelte and Vue Vapor. Round B reversed both orders. Each case used 15 fresh
page samples per framework per round, or 25 for selection. The harness
recorded total, script and paint times at 0.1 ms precision. Each combination
of case, framework and round ran in a separate invocation. Builds, tests and
profiling ran outside the timed batches. Normal desktop activity continued.

Both CPU scores divide each case statistic by the fastest value among these
five entries. The benchmark results UI takes the weighted geometric mean of
these ratios using medians and the nine weights in
[Common.ts](https://github.com/krausest/js-framework-benchmark/blob/c821254606a2450de0d90f5c95042ab4ab862e0b/webdriver-ts-results/src/Common.ts#L351-L380).
The historical Fict calculation uses arithmetic means and equal weights.
The pooled scores combine samples **before** computing each statistic and
normalizing. The memory score and the combined size and first paint score
each use the equal-weight geometric mean of three ratios based on medians.
Lower values are better throughout.

| CPU score                   | Vue Vapor |    Solid | Svelte 5 |     Fict | React Compiler |
| :-------------------------- | --------: | -------: | -------: | -------: | -------------: |
| A · weighted medians        |  1.013302 | 1.019291 | 1.057152 | 1.165468 |       1.418523 |
| A · equal-weight means      |  1.007373 | 1.027449 | 1.084735 | 1.147326 |       1.677366 |
| B · weighted medians        |  1.013169 | 1.019788 | 1.060065 | 1.165811 |       1.422903 |
| B · equal-weight means      |  1.012240 | 1.024742 | 1.083835 | 1.144882 |       1.674266 |
| Pooled · weighted medians   |  1.012238 | 1.013810 | 1.057968 | 1.164963 |       1.420034 |
| Pooled · equal-weight means |  1.007400 | 1.023683 | 1.081686 | 1.143386 |       1.671806 |

Fict missed its unrounded **≤1.10** equal-weight target in both rounds and
after pooling. The following means allow comparison with the calculation used
in previous README tables. The browser, benchmark revision, Vue Vapor build
and Fict build path differ from September. Changes in these scores cannot be
attributed to the Fict version alone. The round spread is descriptive and
does not estimate a confidence interval.

| Mean total time (ms)            | Vue Vapor |  Solid | Svelte 5 |   Fict | React Compiler |
| :------------------------------ | --------: | -----: | -------: | -----: | -------------: |
| Create rows (1k)                |     30.93 |  30.75 |    31.36 |  37.10 |          37.16 |
| Replace all rows (1k)           |     34.83 |  34.58 |    35.59 |  42.93 |          43.88 |
| Partial update (every 10th row) |     19.21 |  18.89 |    19.97 |  21.17 |          25.96 |
| Select row                      |      6.26 |   7.00 |     9.45 |   6.73 |          13.90 |
| Swap rows                       |     22.99 |  23.03 |    23.50 |  23.50 |         145.72 |
| Remove row                      |     17.47 |  17.28 |    17.46 |  17.71 |          19.81 |
| Create many rows (10k)          |    329.37 | 327.97 |   334.57 | 373.19 |         500.02 |
| Append rows (1k to 1k)          |     37.69 |  36.89 |    36.88 |  43.44 |          42.84 |
| Clear rows (1k)                 |     15.49 |  17.06 |    17.80 |  20.42 |          26.25 |
| **Equal-weight score (means)**  |     1.007 |  1.024 |    1.082 |  1.143 |          1.672 |

### Script and paint costs

Creating 10,000 rows took 371.75 ms in Fict and 328.35 ms in Solid. Script
time differed by 42.95 ms, compared with 1.55 ms for paint. The trace points
to row creation in JavaScript as the first place to profile. These timings do
not identify a particular function or allocation as the cause. The driver
measures different intervals for total time, script and paint, so the two
components need not sum to the total.

| Median time (ms)                | Fict script | Solid script | Fict paint | Solid paint |
| :------------------------------ | ----------: | -----------: | ---------: | ----------: |
| Create rows (1k)                |        9.85 |         3.50 |      26.20 |       26.65 |
| Replace all rows (1k)           |       15.05 |         6.90 |      26.70 |       26.70 |
| Partial update (every 10th row) |        2.70 |         1.70 |      16.00 |       14.65 |
| Select row                      |        1.20 |         1.40 |       4.20 |        4.00 |
| Swap rows                       |        2.20 |         1.90 |      18.85 |       18.50 |
| Remove row                      |        1.10 |         0.70 |      15.10 |       15.05 |
| Create many rows (10k)          |       74.20 |        31.25 |     287.65 |      286.10 |
| Append rows (1k to 1k)          |       11.15 |         4.00 |      30.60 |       30.95 |
| Clear rows (1k)                 |       16.50 |        13.10 |       2.05 |        2.00 |

### Whole-page memory

Each cell is the median of three independent page measurements after forced
garbage collection (45 samples). The harness calls
`performance.measureUserAgentSpecificMemory()` and divides bytes by 1,048,576.
With 1,000 live rows Fict used the most memory, about 2.12 times Solid's value.
After five create/clear cycles it fell to 1.387 MiB. This small snapshot cannot
establish a leak or predict memory use in a different application.

| Page memory                          | Vue Vapor | Solid | Svelte 5 |  Fict | React Compiler |
| :----------------------------------- | --------: | ----: | -------: | ----: | -------------: |
| Ready (MiB)                          |     0.760 | 0.604 |    0.668 | 0.952 |          1.170 |
| After creating 1k rows (MiB)         |     3.091 | 2.671 |    2.862 | 5.676 |          4.574 |
| After five create/clear cycles (MiB) |     1.068 | 0.773 |    0.983 | 1.387 |          1.946 |
| **Memory score**                     |     1.262 | 1.000 |    1.147 | 1.818 |          2.029 |

### Transfer size and first paint

Five independent runs rotated which framework went first. Sizes were identical
across runs. The harness counts the HTML and JavaScript served for each
implementation, excluding shared CSS and HTTP headers. The server compresses
responses of at least 1,024 bytes with Brotli. Median first paint includes
local server compression and browser scheduling. This harness revision has
no active Lighthouse startup group.

| Size and first paint           | Vue Vapor | Solid | Svelte 5 |  Fict | React Compiler |
| :----------------------------- | --------: | ----: | -------: | ----: | -------------: |
| Uncompressed (KiB)             |      53.3 |  11.5 |     26.6 |  98.5 |          183.0 |
| Brotli (KiB)                   |      18.7 |   4.5 |      9.7 |  29.6 |           50.0 |
| First paint (ms)               |     108.8 |  66.5 |     74.2 | 165.3 |          269.3 |
| **Size and first paint score** |     3.159 | 1.000 |    1.772 | 5.193 |          8.946 |

<!-- runtime-benchmark-npm:end -->

### Reproduce the npm comparison

From the Fict repository, verify the tables offline with
`node scripts/runtime-benchmark-report.mjs --archive docs/benchmarks/runtime-npm-2026-12-15.json --check-readme`.
The script checks the artifact archive digest, sample counts, means, medians,
scores, target and document tables. It also runs in `pnpm test:review-regressions`.

The snapshot contains the five implementations, production bundles, harness,
locks, collection scripts and the original data under `evidence/`. The
collection run checked the input hashes before and after timing. Replaying all
1,450 local Chrome traces reproduced all 4,350 stored durations. The archive
includes their hashes and extracted times in `evidence/trace-checks.json`.
The original trace files remain local. One React Compiler clear sample in
round A logged a 5.593 ms gap between mouse down and click. The timer starts
at click and the sample is included.

For a fresh run on macOS arm64, start at the root of this Fict repository.
Use Chrome at `/Applications/Google Chrome.app`. The collector records the
sibling Fict checkout's revision and checks it against the native binding
manifest. The commands below create separate checkouts at the measured
revisions, then restore the captured files and local Fict entry there.
Only the root install needs the ESLint peer dependency workaround.

```sh
set -e
archive="$PWD/docs/benchmarks/runtime-npm-artifacts-2026-12-15.tar.gz"
work=$(mktemp -d)
git clone --local --no-checkout . "$work/fict"
git -C "$work/fict" checkout --detach cf8ce1b285f6d77dccd25596090a6e4fa1d35671
git clone --no-checkout https://github.com/krausest/js-framework-benchmark.git "$work/benchmark"
cd "$work/benchmark"
git checkout --detach c821254606a2450de0d90f5c95042ab4ab862e0b
tar -xzf "$archive"
pwd
npm ci --legacy-peer-deps --ignore-scripts
(cd server && npm ci --ignore-scripts)
(cd webdriver-ts && npm ci --ignore-scripts && npm run compile)
(cd webdriver-ts-results && npm ci --ignore-scripts)
for name in vue-vapor solid svelte react-compiler-hooks fict
do
  (cd "frameworks/keyed/$name" && npm ci --ignore-scripts && npm run build-prod) || exit 1
done
npm start
```

With the local server listening on port 8080, run the following in a second
terminal from the benchmark directory printed by `pwd`. The collector stores
each round separately and skips completed invocations when restarted.
Use a fresh measurement directory for another run. The original commands and
timestamps are in the JSON archive.

```sh
set -e
node cli.js rebuild-single --ci -f keyed/fict
webdriver-ts/node_modules/.bin/tsc -p frameworks/keyed/fict/tsconfig.json
cd webdriver-ts/measurement
node ../dist/isKeyed.js --headless --framework keyed/fict keyed/react-compiler-hooks keyed/solid keyed/svelte keyed/vue-vapor > keyed.log
node ../dist/isCSPCompliant.js --headless true keyed/fict keyed/react-compiler-hooks keyed/solid keyed/svelte keyed/vue-vapor
for name in fict react-compiler-hooks solid svelte vue-vapor
do
  node model-check.mjs --name "$name" > "model-$name.log" || exit 1
done
caffeinate -i node collect.mjs
node aggregate.mjs
node verify-traces.mjs
../../server/node_modules/.bin/tsx --tsconfig ../../webdriver-ts-results/tsconfig.json crosscheck.cts
```

## Strict keyed fixture

`pnpm perf:build` now requires `strictGuarantee: true` and zero diagnostics, and
records those exact options with the native and production bundle hashes. The
compiler preserves direct array type contracts through immutable aliases and
shallow copies, distinguishes scalar search results from retained references,
and keeps dynamic element reads reactive.

The fixture retains its explicit selector and per-row signals. Label updates use
one synchronous `untrack` inside the batch; each rendered label owns its tracked
signal read. Removal uses `findIndex`, a shallow copy, and `splice` directly.
Unknown local helper calls still require their own lifetime contract: this change
does not introduce general interprocedural borrowing or infer signal identity
from a structural TypeScript function type.

The fixture's untracked row capture relies on the row object staying identical
while its key is present. Applications replacing an object under the same key
must read the item reactively, for example through a keyed row component's props.
Generic VNode array rendering retains its existing replacement behavior; keyed
DOM identity checks apply to the direct DOM list lowering.

The npm entry follows the [workspace fixture](../scripts/fixtures/runtime-benchmark/main.tsx).
It uses a single selected ID, a selector and a signal for each label. The
0.37.0 compiler supports the two `textContent` property bindings, but its JSX
types omit the property. The archived entry marks those two lines with
`@ts-expect-error`. The TypeScript check passes with those exceptions.

The remaining dated sections preserve the 0.35.0 and 0.34.0 workspace
measurements and experiments. See the [implementation checklist](./reactivity-implementation-plan.md)
for the corresponding compiler, runtime and application evidence.

## September review fixes for 0.35.0

The [2026-09-14 archive](./benchmarks/runtime-review-fixed-2026-09-14.json)
measures compiler/runtime revision `b8598af2` after the call-prop, consumer
control-flow and Resource ownership fixes. Compilation uses
`strictGuarantee: true` with zero diagnostics. The four reference bundles and
versions are unchanged from the earlier archive; Fict is rebuilt from the clean
qualified tree. This is the final September workspace comparison.

| Framework      |  Round A | Reverse-order round B | Pooled case means |
| -------------- | -------: | --------------------: | ----------------: |
| Vue Vapor      | 1.009513 |              1.009246 |          1.009031 |
| Solid          | 1.045849 |              1.038513 |          1.041863 |
| Svelte 5       | 1.091156 |              1.091519 |          1.090958 |
| Fict           | 1.116696 |              1.110706 |          1.113341 |
| React Compiler | 1.741289 |              1.751686 |          1.745870 |

Fict's exact pooled score is **1.113341327503323**. The unrounded **≤1.10** check is **FAIL** after pooling and **FAIL / FAIL** for the individual rounds.
The score pools case means before normalization. Both complete rounds retain
15 samples per case, except selection with 25, for 1,450 CPU samples. Round B
reverses case and framework order. All five entries pass the official keyed
create/remove/swap checks; Fict passes 15 model checks through 11,000 rows.

The environment remains Chrome 152.0.7977.83, headless macOS arm64. No task
builds, tests or profiles overlap either CPU round or the following memory run.
Normal desktop and operating-system activity is not disabled. Round variation
is descriptive and is not a confidence interval; historical timings do not
isolate the cost of an individual correctness fix.

| Case       | Fict script (ms) | Solid script (ms) | Fict paint (ms) | Solid paint (ms) |
| ---------- | ---------------: | ----------------: | --------------: | ---------------: |
| Create 1k  |            8.713 |             3.537 |          26.163 |           26.167 |
| Replace 1k |           14.010 |             7.223 |          26.873 |           27.143 |
| Create 10k |           67.760 |            33.823 |         290.550 |          288.667 |
| Append 1k  |            9.283 |             4.030 |          30.800 |           31.590 |

The measured creation work still includes additional Fict script cost compared
with the frozen Solid implementation. Script and paint need not sum to total
elapsed time. Explicit selectors, per-row signals and stable captures remain
fixture choices; these results do not establish general compiler graph fusion.

With reference means and other cases fixed, reaching 1.10 still requires a 1.198% reduction in the aggregate geometric ratio, or equal 2.676% reductions in total time across the four creation/replacement/append cases. This is arithmetic, not a demonstrated optimization.

Memory uses three forced-GC whole-page MiB samples per entry/case (45 samples),
separate from CPU timing and excluded from the CPU score:

| Framework      |    Ready | Create 1k | Create and clear 1k |
| -------------- | -------: | --------: | ------------------: |
| Vue Vapor      | 0.689200 |  2.959201 |            1.007796 |
| Solid          | 0.590933 |  2.681660 |            0.770293 |
| Svelte 5       | 0.679962 |  2.896971 |            1.019563 |
| Fict           | 0.891624 |  4.541910 |            1.316774 |
| React Compiler | 1.171323 |  4.605731 |            1.963831 |

The [compressed artifact snapshot](./benchmarks/runtime-review-fixed-artifacts-2026-09-14.tar.gz)
retains sources, locks, production bundles, CSS and the executed harness. The
archive records every invocation, sample and hash. Run
`node scripts/runtime-benchmark-report.mjs --archive docs/benchmarks/runtime-review-fixed-2026-09-14.json`
to recompute these historical equal-weight results.
The [review-fix qualification](./reactivity-review-fixes-2026-09-14.md) records
correctness and package/application verification for the same source tree.

## Earlier strict comparison: 2026-09-14

This historical [complete archive](./benchmarks/runtime-qualified-2026-09-14.json) records the
0.35.0 workspace compiler/runtime at `6a716534`, strict compilation with zero
diagnostics, the four frozen reference implementations, their exact versions and
hashes, and all 1,450 reported CPU samples. Every entry passes the official keyed
create/remove/swap checks. Fict also passes 15 model checks through 11,000 rows.

Chrome 152.0.7977.83 runs headless on macOS arm64. Each round has 15 samples per
case, except selection with 25. The nine CPU cases have equal weight, normalized
to the fastest mean among these five implementations. Round B reverses both case
and framework order, using separate invocations to avoid the harness sorting the
requested frameworks back into their original order.

| Framework                    |  Round A | Reverse-order round B | Pooled case means |
| ---------------------------- | -------: | --------------------: | ----------------: |
| Vue Vapor 3.6.0-alpha.2      | 1.010112 |              1.008518 |          1.008628 |
| Solid 1.9.3                  | 1.036417 |              1.042421 |          1.038740 |
| Svelte 5.42.1                | 1.085088 |              1.085310 |          1.084452 |
| Fict 0.35.0                  | 1.113658 |              1.114213 |          1.113164 |
| React 19.0.0 + Compiler beta | 1.749625 |              1.749540 |          1.748325 |

The exact Fict pooled score is **1.1131642824390815**. The unrounded **≤1.10**
target fails in both rounds and after pooling. Pooling happens at the case-mean
level before normalization; it is not an average of the round scores. Per-round
variation is descriptive, not a confidence interval. The harness retains all
samples, writing durations at its standard 0.1 ms precision. No task builds,
tests, profiling or other timing runs overlap these CPU batches; normal desktop
and operating-system activity is not disabled.

Creation remains the main gap. Script and paint are reported separately; they
do not necessarily sum to total time because the harness also measures other
intervals. The profile's native `(program)` samples are not a paint measurement.

| Case       | Fict script (ms) | Solid script (ms) | Fict paint (ms) | Solid paint (ms) |
| ---------- | ---------------: | ----------------: | --------------: | ---------------: |
| Create 1k  |            9.090 |             3.593 |          26.247 |           26.193 |
| Replace 1k |           13.853 |             7.220 |          26.863 |           26.910 |
| Create 10k |           68.943 |            33.747 |         289.703 |          288.200 |
| Append 1k  |            9.340 |             4.030 |          31.120 |           31.210 |

The separate G4 profiles locate allocation in managed binding/effect setup,
listener registration and keyed ownership. G4 removes a forwarding layer and
reduces live memory, but does not establish an overall CPU speed win. Source
selectors, per-row signals and stable captures remain explicit fixture choices.
These results do not certify general graph fusion or infer an optimal row model.

With all reference means and other cases fixed, reaching 1.10 would require a
further 1.183% reduction in the aggregate geometric ratio. Equal 2.641% reductions
in total time across create 1k, replace, create 10k and append would suffice
arithmetically. That is a remaining performance budget, not a demonstrated
optimization. Historical 0.34.0 batches cannot isolate the cost of the new async
semantics from other changes or host variation.

### Page memory

The separate forced-GC memory run uses three page samples per entry/case, for
45 samples total. Values are whole-page MiB, not JS heap-only bytes. Memory does
not contribute to the CPU score.

| Framework      |    Ready | Create 1k | Create and clear 1k |
| -------------- | -------: | --------: | ------------------: |
| Vue Vapor      | 0.703722 |  2.960166 |            1.007862 |
| Solid          | 0.592668 |  2.680843 |            0.773015 |
| Svelte 5       | 0.677943 |  2.897445 |            1.019110 |
| Fict           | 0.924386 |  4.539746 |            1.290431 |
| React Compiler | 1.151707 |  4.605636 |            1.953694 |

Fict's 1k result agrees closely with G4's independent candidate measurement
(4.541471 MiB). It remains higher than the Solid reference. Three samples do not
establish a memory confidence interval or a general application footprint.

### Reproduction and README consistency

The archive includes a compressed snapshot of HTML, authored sources, configuration,
lockfiles, production bundles, shared CSS and the executed harness JavaScript.
Use the recorded js-framework-benchmark revision `c7c90491`, the captured dependency
locks and the archived per-invocation commands. Both rounds preserve their actual
ordering. The first round's successful measurements were recovered after the
collector initially confused a package manifest version with the harness's
framework version; no CPU invocation or sample was replaced.

`node scripts/runtime-benchmark-report.mjs --archive
docs/benchmarks/runtime-qualified-2026-09-14.json` recomputes this historical
archive. The default `--check-readme` command checks both December runs,
including every sample mean, round score, pooled score, unrounded target result,
compressed artifact hash, README table, versions and build revision. The
same check runs through `pnpm test:review-regressions` in precommit, CI and release
qualification. The archived versions are local reference builds, not a claim
about the latest available framework releases or remote CI results.

## Strict 0.35.0 creation costs: 2026-09-14

The managed binding owner now stores the prepared value directly. This removes
the separate value cell and two forwarding closures per binding. Graph nodes,
subscriptions, preparation before cleanup/commit, pending/error handling and
callback argument counts keep their existing behavior. This targets runtime
allocation; it does not add compiler fusion or change the authored row model.

The [archive](./benchmarks/runtime-creation-cost-2026-09-14.json) contains both
complete CPU rounds, every sample, forced-GC memory results, source snapshots,
build provenance and links to the compressed raw CPU/allocation profiles.
Both entries compile the same strict fixture to identical JavaScript and use
different frozen runtime bundles based on `b85633a6`.

| Candidate / current strict baseline | CPU geometric ratio |
| ----------------------------------- | ------------------: |
| Complete round A                    |            1.005786 |
| Complete reverse-order round B      |            0.988070 |
| Pooled case means                   |            0.996874 |

Each round has 18 records and 290 samples: 15 per case except selection with 25.
Round B reverses the case order and runs the candidate before the baseline in
separate invocations. Selection changes direction between rounds. The pooled
point estimate does **not** establish a stable overall CPU improvement. Pooled
1k creation is 0.56% slower and append is 1.07% slower; 10k creation script time
and clear improve in both rounds. These ratios do not evaluate the five-framework
1.10 target.

| Page memory after forced GC (MiB) | Baseline | Candidate |
| --------------------------------- | -------: | --------: |
| Ready                             | 0.926482 |  0.925769 |
| Create 1k                         | 4.691704 |  4.541471 |
| Create and clear 1k               | 1.294806 |  1.292479 |

The 1k live-page reduction is 3.20%; ready and cleared pages are effectively
unchanged. There are three independent page samples per entry/case. Separate
allocation profiles estimate 4.6%–8.4% fewer allocated bytes across creation,
replacement and append. Those samples include collected objects and profiler
overhead; they are not retained heap or official CPU scores. The change is adopted
for allocation/live-memory savings, with the CPU tradeoffs above.

Validation passes 1,548 runtime tests (eight existing skipped cases), four
separately enabled GC stress tests, 615 native compiler/runtime/SSR cases,
source/test typechecks and runtime lint. Both frozen entries pass 15 browser model
checks through 11,000 rows and the three official keyed checks. No build, test,
profile or other timing run overlaps the CPU/memory batches. The older ID-effect
and class/label fusion experiments remain historical rejected prototypes; these
results do not qualify either on the new async stack.

To reproduce diagnostic sampling after a named strict build:

```sh
node scripts/runtime-benchmark-build.mjs --name fict-profile --sourcemap
node scripts/runtime-benchmark-profile.mjs --name fict-profile --output test-results/fict-profile.json
```

The profiler checks local/served bundle identity, records exact settings, and
keeps all 30 captures for the five scenarios, three fresh pages and separate
CPU/allocation modes. Use a new output filename for each run.

## Implemented optimizations: 2026-09-13

The default fixture, compiler, and runtime now include the follow-up changes. The
[implementation archive](./benchmarks/runtime-implementation-2026-09-13.json)
records the complete five-framework CPU batches, all samples, frozen sources and
bundle hashes, exact workspace patches, and the strict unrounded 1.10 check.
The earlier 1.33 comparison and source experiments remain below as history.

### What is implemented

- The default fixture uses `createSelector`, per-row label signals with `batch`,
  `textContent`, and stable row captures with `untrack`. These use existing APIs
  and the same representation strategies as the recorded Solid implementation.
- The compiler marks template path resolutions that precede all dynamic
  bindings. Fresh templates use `firstChild` / `nextSibling` traversal;
  hydration still uses logical slot matching. This is an automatic compiler
  optimization for eligible templates, independent of the benchmark fixture.
- Fixed `textContent` bindings avoid a generic property dictionary. DOM property
  conversion, reactive getters, and repair after external DOM mutation remain
  covered by tests.
- Completed render effects release their ownership when they have no reactive
  dependencies, owned children, or cleanup. Effects with future work retain
  their lifetime and cleanup behavior.
- Keyed items allocate their tracking signal on the first tracked read. Stable
  untracked captures avoid an unused reactive node; later subscriptions and
  same-object updates still work.
- Root mount state lives on the root, cleanup uses fewer nested context
  wrappers, and unused deferred-ref state is not allocated during destruction.
- Keyed rows reuse successful DOM-brand validation. Clear uses one
  `replaceChildren` call when the list owns all container children, preserving
  its two marker nodes. Shared containers keep bounded range deletion.

The compiler does not automatically turn arbitrary row models into selectors,
per-row signals, or untracked captures. Those are explicit choices in the default
fixture. Arbitrary JSX getters retain their ownership path, and object
replacement under an existing key retains reactive item tracking. The prototype
that removed the row-ID effect at compile time and the prototype that fused
class/label effects were not adopted: their complete measured scores were worse.

### CPU results and the strict 1.10 check

The archived five-framework CPU geometric means are Vue Vapor **1.012232**, Solid **1.038705**, Svelte 5 **1.082474**, Fict **1.100919**, React Compiler **1.745426**.
The [September archive](./benchmarks/runtime-implementation-2026-09-13.json) retains the case means. Each batch has 45
result records and 725 CPU samples; both complete batches remain in the archive.

| Qualification                                      | Same-batch geometric mean | Original fixed baseline | Strict ≤1.10, same batch / fixed |
| :------------------------------------------------- | ------------------------: | ----------------------: | :------------------------------- |
| First implemented candidate                        |                  1.108257 |                1.116030 | fail / fail                      |
| Final implementation, including lazy item tracking |                  1.100919 |                1.104012 | fail / fail                      |

The strict **≤1.10** check did **not** pass under either normalization. The comparison uses
the original numeric scores, not rounded display values. Fixed denominators make
the historical comparison independent of changes in reference-framework timing.
The combined fixture/compiler/runtime change reduces the fixed-baseline score by
**16.99%** from the original **1.329953**. These separate batches
do not isolate the contribution of each individual optimization.

Creation still has more JavaScript work than Solid, while browser rendering time
is much closer. These are means from the final qualification, in milliseconds:

| Operation              | Fict script | Solid script | Fict paint | Solid paint |
| :--------------------- | ----------: | -----------: | ---------: | ----------: |
| Create rows (1k)       |       8.727 |        3.613 |     26.247 |      26.100 |
| Create many rows (10k) |      67.167 |       33.707 |    287.407 |     287.800 |
| Clear rows (1k)        |      14.047 |       15.173 |      1.627 |       1.780 |

A separate five-page profile of the first implemented candidate partitioned clear
into **2.947 ms** before the DOM removal and **11.408 ms** in
`replaceChildren`, with 4× CPU throttling. Native DOM removal dominates that
handler. The diagnostic is archived separately and excluded from CPU scoring.
Further gains need measured reductions in binding/ownership creation and DOM
work; removing required getter ownership or cleanup semantics is not justified
by the remaining target gap.

### Page memory

A separate three-sample batch uses the harness's page-memory measurement after
forced GC. The source-only baseline and final implementation use the same
authored fixture; the original entry retains the original row model.

| Page memory (MiB)                   | Original fixture/runtime | Optimized fixture, old runtime | Final implementation |
| :---------------------------------- | -----------------------: | -----------------------------: | -------------------: |
| Ready                               |                    0.894 |                          0.903 |                0.905 |
| After creating 1k rows              |                    5.324 |                          5.090 |                4.440 |
| After creating and clearing 1k rows |                    1.411 |                          1.351 |                1.292 |

These are page-memory snapshots, rather than JavaScript-heap-only measurements.
Long-running ownership and disposal behavior is also checked by the separate
GC-enabled stress suite. Raw memory samples, commands, and build provenance are
included in the implementation archive.

### Correctness and reproducibility

The implementation passed 1,456 runtime tests, four separately enabled long
stress tests with exposed GC, 185 Fict tests, 402 SSR tests, 119 native compiler /
DOM / SSR / source-map tests, and 56 Rust OXC tests. Runtime source and test
typechecks, runtime ABI checks, package export and bundler smoke checks passed.
The frozen benchmark build passed 15 browser model checks through 11,000 rows
and official keyed creation, removal, and swap checks.

The measured implementation is an uncommitted workspace patch based on
`27dbe2d99e69341b64cc136a14d2829bc4d69fba`, still identifying as version 0.34.0.
Its provenance includes the runtime, compiler, fixture, and builder diffs.
Reference versions, production bundles, browser, harness revision, throttling,
and sample counts match the recorded comparison conditions below. Each complete
batch remeasures all five frameworks; CPU timing runs have no concurrent builds,
tests, profiles, or other benchmark runs. These results describe the local
implementation, not an npm release or an upstream benchmark submission.

## Framework comparison: 2026-09-12

This historical comparison records the five-framework CPU batch before the
fixture and compiler/runtime optimizations. The
[archived comparison data](./benchmarks/js-framework-benchmark-2026-09-12.json)
contains all 45 original result records, individual samples, source and bundle
hashes, dependency versions, the runner command, and aggregation details.

| Implementation | Version                                                                  |
| -------------- | ------------------------------------------------------------------------ |
| Vue Vapor      | 3.6.0-alpha.2                                                            |
| Solid          | 1.9.3                                                                    |
| Svelte         | 5.42.1                                                                   |
| Fict           | 0.34.0, runtime `b79c649481b672cf7580c25dcf4522942ccaf213`               |
| React Compiler | React / React DOM 19.0.0; compiler plugin `19.0.0-beta-37ed2a7-20241206` |

The harness revision is `c7c90491feb3f9be93177e3a7edd99707847da27`. Chrome
152.0.7977.83 ran headless on macOS arm64. There are 15 samples per CPU case,
except selection with 25. CPU slowdown is 4× for partial update, selection, swap,
and clear; 2× for removal; and disabled for creation, replacement, and append.
No builds, tests, profiles, or other timing runs ran concurrently.

The runner sorted entries as Fict, React Compiler, Solid, Svelte, and Vue Vapor
within each case. All five passed official keyed creation/removal/swap checks.
Reference entries use the harness source and locked dependencies, with production
builds in isolated directories. React's build enables the compiler plugin with
`compilationMode: "infer"`. Fict uses the same frozen native-compiled fixture and
bundle as the completed runtime audit; its bundle digest was checked over HTTP.

The CPU geometric mean assigns equal weight to the nine cases. For each case,
divide each implementation's mean total duration by the lowest mean among these
five, then take the geometric mean of those nine ratios. Memory and size are
excluded. The archive retains the original precision and samples.

These are explicit local versions, rather than claims about the latest releases.
Each framework retains its own benchmark implementation: Fict uses immutable
`$state` row data and direct selected-row equality, while Solid uses per-row
signals and a selector. The comparison therefore measures the resulting compiled
applications, including representation and compiler differences. It is not an
isolated comparison of reactive primitives or a universal ranking.

## Source optimization experiments: 2026-09-12

A follow-up investigation held runtime `b79c6494` and the native compiler binary
constant while changing the benchmark source. The best complete nine-case result
was **1.128453**, a **15.15%** reduction in geometric-mean total duration against
the original five-framework comparison's fixed per-case denominators. A strict
**1.10** was not reached; it requires another **2.52%** reduction from this variant.

The [experiment archive](./benchmarks/runtime-optimization-2026-09-12.json) preserves
all 69 result groups and 1,025 CPU samples, source snapshots indexed by SHA-256,
compiler diagnostics, bundle/module hashes, operation counts, runner commands,
and both normalization calculations. Repository revision `27dbe2d9` contains only
documentation changes after the recorded runtime revision. Those runs changed only the benchmark source or generated-code prototypes.
The subsequent implementation adopts the source strategy and changes the compiler
and runtime; its results are recorded separately.

### Source changes and bottlenecks

The original fixture uses immutable arrays and string labels, direct selected-row
equality, and dynamic JSX text children. The optimized source uses the existing
`createSelector` API, per-row `createSignal` labels with `batch`, `textContent`
properties, and stable row objects captured with `untrack`. Solid's recorded
implementation uses the corresponding selector, signal, and text-property
strategies. React Compiler retains immutable row updates and a separate `Row`
component; its source strategy is closer to the original Fict fixture.

Separate instrumented builds confirmed the following counts for 1,000 rows:

| Operation                                         | Original fixture | Selector + textContent |
| ------------------------------------------------- | ---------------: | ---------------------: |
| Roots created during row creation                 |            3,000 |                  1,000 |
| Temporary roots immediately destroyed             |            2,000 |                      0 |
| Render effects created                            |            3,000 |                  3,000 |
| Comment nodes inside tbody                        |            2,002 |                      2 |
| Class binding evaluations when changing selection |            1,000 |                      2 |
| Per-text-node removal calls during clear          |            2,000 |                      0 |

Class evaluation counts are not counts of actual DOM writes; caches skip unchanged
values. The generic `insert` path creates an evaluation root to own work created
inside arbitrary getters, then destroys it when the result is primitive. This
ownership behavior must be preserved for general JSX. Instrumented bundles were
used only for operation counts, never for the CPU measurements.

Per-row label signals also avoid replacing the array and diffing the list during
partial updates. `textContent` alone did not improve that case's total duration
in the screening batch: lower script time coincided with higher paint time.
Click delegation, keyed updates, bulk clear via `Range.deleteContents`, and
omission of unused index signals were already present in the original runtime.

Stable row capture assumes that retained keys keep the same row object and labels
change through their signals. It does not preserve arbitrary same-key object
replacement semantics. The source snapshots are benchmark representations, not
an unconditional transformation for all application lists.

### Complete CPU results

Mean total durations are milliseconds, including rendering. The original column
comes from the earlier five-framework batch. The source variant, ID prototype,
Solid, and Vue Vapor were measured together in a later batch; fusion was measured
in a subsequent single-entry batch. Each has 15 samples per case, with 25 for
selection, using the same browser, production build settings, and CPU throttling.

| Case                                        | Original Fict | Source optimization | ID prototype | Fusion prototype |
| ------------------------------------------- | ------------: | ------------------: | -----------: | ---------------: |
| Create 1k                                   |        38.907 |              36.900 |       35.393 |           34.840 |
| Replace 1k                                  |        45.840 |              42.247 |       42.327 |           41.107 |
| Partial update                              |        22.793 |              19.327 |       20.087 |           20.220 |
| Select                                      |        12.604 |               6.044 |        6.740 |            6.496 |
| Swap                                        |        23.200 |              22.913 |       22.773 |           22.820 |
| Remove                                      |        17.680 |              17.520 |       17.400 |           17.693 |
| Create 10k                                  |       408.420 |             375.220 |      365.540 |          362.327 |
| Append 1k                                   |        45.020 |              41.647 |       41.847 |           41.200 |
| Clear                                       |        26.793 |              20.660 |       20.287 |           23.067 |
| **Geometric mean, original fixed baseline** |  **1.329953** |        **1.128453** | **1.135394** |     **1.141405** |

The source optimization scores **1.118710** if normalized instead against the
fastest means of the four entries in its own batch. This different denominator
must not be substituted into the original five-framework ranking. The archive
retains the fresh Solid and Vue Vapor samples as well as both calculations.

The ID prototype manually replaces the invariant ID binding with a one-time DOM
write. Fusion additionally groups the pure class and label setters in one existing
managed render effect per row. Both modify generated code; neither is a current
compiler feature. Neither established an aggregate improvement over the source
variant. Fusion increased clear time to 23.067 ms, and its specific allocation,
dependency-disposal, and GC contributions have not been isolated with a profile.

### Validation and remaining work

The initial screening batch contains six entries across four cases, with 10
samples per case and 20 for selection. Complete measurements add 36 result groups
for the four-entry batch and nine for fusion. Raw means, medians, standard
deviations, sample counts, and frozen bundle hashes were verified. Every measured
Fict variant passed 15 browser model checks, including 11,000 rows, and the
official keyed creation/removal/swap checks. Builds, behavior checks, and timing
measurements ran separately.

An excluded source variant used a callback-local row alias in its JSX key. That
form fell back from `createKeyedList` to generic insertion and failed retained DOM
identity checks. Keeping `key={item.id}` on the callback parameter preserved the
keyed path. No timing results from the failing variant contribute to these scores.

To reach 1.10 with the other eight cases unchanged, clear would need to fall from
20.660 ms to about **16.418 ms**; the remeasured Vue Vapor clear mean was 15.647 ms.
Alternatively, an equal **4.49%** reduction across creation, replacement, creation
of 10k rows, append, and clear would meet the same mathematical budget. These are
targets, not measured Fict improvements.

The follow-up implementation adopts the source changes, specializes compiler
template traversal, and reduces runtime binding and ownership costs. Arbitrary
JSX getters and keyed-object replacements still require their general paths;
the source transformation is not inferred unconditionally. General getter ownership, cleanup
ordering, error handling, and disposal reentrancy remain required semantics.
The experimental CPU scores do not qualify new compiler passes, memory behavior,
or a released implementation.

## Recorded snapshot: 2026-09-12

The [runtime audit](./benchmarks/runtime-2026-09-12.json) compares initial runtime
`43ecf80abde2d8c01d29c0b72e393d66ffd75e8f` with final runtime
`b79c649481b672cf7580c25dcf4522942ccaf213`. Both identify as 0.34.0; the latter is
a local revision with the runtime audit fixes. This snapshot is not an npm or
upstream benchmark publication.

The [archived data](./benchmarks/runtime-2026-09-12.json) contains 52 original
result records with individual samples, summary statistics, source revisions,
and artifact digests. The two compiled application files have identical SHA-256
`9c515000e90780f00b684791f7b4dc674d7da7ea56c00d1b7e2b0594d7c25307`; the initial
provenance predates the compiled-digest field, so its frozen artifact was checked
directly. This holds compiler output constant for the runtime comparison.

### Conditions

- Harness revision: `c7c90491feb3f9be93177e3a7edd99707847da27`.
- Browser: Chrome 152.0.7977.83, headless, on macOS arm64; Node 24.16.0 and pnpm 9.1.1.
- Fixture: the original source, preserved in the
  [source experiment archive](./benchmarks/runtime-optimization-2026-09-12.json), compiled
  by the native Rust compiler with `dev: false` and `strictGuarantee: false`, then
  bundled in production mode targeting ES2022. The fixture uses immutable `$state`
  row data and direct selected-row equality.
- CPU slowdown: 4× for partial update, selection, swap, and clear; 2× for removal;
  no slowdown for creation, replacement, or append. Both runtime builds use the
  same factors. Durations include browser rendering.
- Main CPU batch: 15 samples per case, except selection with 25. No builds,
  tests, profiles, or other timing runs ran concurrently.
- Correctness: 15 browser model checks passed, including 11,000 rows, exact row
  contents, retained DOM identities, and disconnected removed rows. The official
  keyed creation/removal/swap checks also passed.

### Reversed-order repeat

Swap and clear were repeated with 30 samples per case. Separate invocations ran
the final runtime first, then the initial runtime. Mean durations are milliseconds.

| Case       | Initial total | Final total | Change | Initial JS | Final JS |
| ---------- | ------------: | ----------: | -----: | ---------: | -------: |
| Swap rows  |        22.657 |      22.860 | +0.90% |      2.153 |    2.550 |
| Clear rows |        26.807 |      25.963 | -3.15% |     23.217 |   22.593 |

Swap total increased 0.203 ms, with standard deviations of 0.744 ms initially and
0.828 ms finally. Its JavaScript mean increased 0.397 ms. Report the observed
variation alongside improvements; these samples do not establish that every
scenario became faster.

### Page memory

The harness forces garbage collection and reports
`performance.measureUserAgentSpecificMemory().bytes / 1024 / 1024`. These are
page-memory measurements in MiB, not just JavaScript heap or process RSS. Each
mean has three samples. Final runtime values were measured in a later batch than
the initial and reference values, using the same harness and browser.

| Case                  | Initial Fict | Final Fict | Change | Solid 1.9.3 |  Vanilla |
| --------------------- | -----------: | ---------: | -----: | ----------: | -------: |
| Ready                 |     0.889927 |   0.895792 | +0.66% |    0.593910 | 0.564170 |
| Create 1,000 rows     |     5.331215 |   5.319437 | -0.22% |    2.683196 | 1.873649 |
| Create and clear rows |     1.518092 |   1.408763 | -7.20% |    0.774947 | 0.646339 |

### Historical reference workloads

The fresh five-framework CPU comparison above supersedes these earlier CPU
reference measurements for README comparisons. The memory measurements in this
snapshot remain part of the original runtime audit.

The runtime-audit archive retains Solid 1.9.3 and vanilla CPU results from an
earlier batch in the same audit, before the final runtime optimizations. Their 1,000-row
creation means were 30.307 ms and 28.800 ms, compared with final Fict's 38.633 ms
in the later runtime comparison. These separate batches do not form a fresh
same-run final ranking.

The Solid reference is an isolated rebuild of the harness implementation with
locally installed Solid 1.9.3; vanilla is the tracked implementation from that
harness revision. Their source and artifact digests are archived with the data.
Solid uses per-row signals and a selector, while the Fict fixture uses immutable
row data and direct equality. Differences therefore include application
representation and compiler output as well as runtime costs. Creation and memory
gaps remain; this snapshot does not establish a universal fastest-framework claim.

## Setup and validation

For workspace experiments, `pnpm perf:build` writes `keyed/fict-local` and
leaves `keyed/fict` untouched. To reproduce the published npm comparison,
follow the [separate instructions above](#reproduce-the-npm-comparison).

Install the benchmark's server and webdriver dependencies using its README, and start its server on `localhost:8080`. Google Chrome must be installed. The default checkout path is `js-framework-benchmark/` at the Fict repository root.

```sh
pnpm perf:build
pnpm perf:check
pnpm perf:run
```

`perf:build` builds the native compiler, `@fictjs/runtime`, and `fict`; compiles the checked-in fixture; and bundles the actual package exports in production mode. No Babel preset or previously installed Fict dependency is used. `provenance.json` records the repository revision, runtime/compiler/fixture/builder diffs, benchmark revision, compiler build identity and options, workspace lockfile digest, source and compiled application digests, and bundle/module digests.

`perf:check` requires the server to discover the requested entry. It runs 15 browser checks covering creation, replacement, repeated partial updates, selection, swapping, removal, append, and clear, including 11,000 rows. It compares all rows with a JavaScript model, checks retained DOM identities and removed nodes, and rejects browser exceptions. It runs separately from timing measurements.

Use named entries to preserve a baseline before making changes:

```sh
node scripts/runtime-benchmark-build.mjs --name fict-baseline
node scripts/runtime-benchmark-check.mjs --name fict-baseline
# After applying the runtime change:
node scripts/runtime-benchmark-build.mjs --name fict-candidate
node scripts/runtime-benchmark-check.mjs --name fict-candidate
```

Both scripts accept `--benchmark-root /absolute/path/to/js-framework-benchmark`. The check also accepts `--url http://localhost:8080` and `--chrome-binary /absolute/path/to/chrome`. The build accepts `--source /absolute/path/to/main.tsx` for a separate source experiment, `--sourcemap` for profiling, and the existing `FICT_COMPILER_NATIVE_PATH` override. Preserve an immutable named entry for every published measurement.

## Measurement

Run the upstream keyed correctness check as well as the model check. From `js-framework-benchmark/webdriver-ts`:

```sh
node dist/isKeyed.js --framework keyed/fict-baseline keyed/fict-candidate --headless --browser chrome
node dist/benchmarkRunner.js --framework keyed/fict-baseline keyed/fict-candidate --benchmark 01_ 02_ 03_ 04_ 05_ 06_ 07_ 08_ 09_ --count 15 --headless
node dist/benchmarkRunner.js --framework keyed/fict-baseline keyed/fict-candidate --benchmark 21_ 22_ 25_ --count 3 --headless
```

Check that the runner lists both requested entries and produces the expected results. Some upstream runner versions exit successfully when no framework matches. Smoke runs validate operations but do not write performance results.

Keep browser version, harness revision, fixture, compiler options, CPU throttling, and sample counts identical. Confirm the compiled application digests match for a runtime-only comparison. Do not run builds, tests, or other benchmarks concurrently with timing runs. Keep raw results and provenance together; repeat close or inconsistent comparisons in alternating order before drawing conclusions. Some harness versions sort frameworks independently of their command-line order; separate single-framework invocations can control the order. Preserve each run's files before the next invocation overwrites them.

The benchmark measures table operations and includes browser rendering. Its CPU, memory, and size results complement the runtime tests, GC-enabled stress checks, packaged entrypoint tests, and application/browser integration tests. A result for a particular checkout and browser does not establish a universal framework ranking or prove absence of runtime defects.
