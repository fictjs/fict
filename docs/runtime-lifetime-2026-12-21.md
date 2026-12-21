# Runtime lifetimes · December 21, 2026 UTC

The [five-framework comparison](./runtime-memory-2026-12-21.md) measures
a table application. The first 42 Fict experiments ask what remains
reachable when an owner, subscriber, request or external handle outlives
its counterpart. Six more workloads measure root creation, bulk cleanup
and the cost of keeping disposed handles. None of these experiments
contribute to the framework rankings.

In 756 fresh Chrome contexts we measured how much memory the runtime
releases when work is cancelled or subscriptions end. For example, the 1,200 cancelled reads used 562,104 extra bytes
with their pending transports held, down from 5,649,388. Holding
16,000 destroyed roots used about half as much heap. Some short root
operations cost more time, as shown in [the timing results](#small-roots-and-bulk-cleanup).

## Reading the results

We compared `388fe8b5c69597e2d0c6bf175536d3839e30bfc5` with a separate control
for each group of workloads. Later changes can affect earlier cases,
so these differences cannot be added together.

The [probe](../scripts/runtime-memory-retention.mjs) bundles each pair
from Git sources with esbuild 0.27.0 in production mode. In Chrome
159.0.8154.108 it creates seven pairs of fresh contexts per case
(588 contexts), alternating the order. After two warmups it records V8
heap usage before the workload, while holding the indicated objects and
after releasing them. Each reading follows two forced collections.

All sizes are **median changes in JS heap bytes from the warmed page**.
The percentage compares the two held medians. The count shows how often
the candidate held fewer bytes in a pair. The last two columns show the
change from the same starting point after release. Negative values mean
the later reading was smaller than the warmed baseline. These measurements
include the harness, weak references, compiled code and spare capacity.
Very small differences are sensitive to collection timing.

## Suspense, error boundaries and resources

Control `0232ad82`. Each case performs 1,200 operations. A consumer can retain the public
handle after unmount, and a transport may ignore cancellation. We keep
the promise and its resolver alive until the final sample. Only the
aborted-signal case deliberately retains the signal along with its
abort reason. The shared request must stay active until its last reader
leaves. Calling a stale reset or resolving a token after unmount must
leave the page empty and the old boundary callbacks inactive.

| Workload                              | Control held | Candidate held |  Change | Lower in | Control after | Candidate after |
| ------------------------------------- | -----------: | -------------: | ------: | -------: | ------------: | --------------: |
| Suspense tokens after unmount         |    3,916,732 |        467,360 | −88.07% |      7/7 |       114,092 |         116,640 |
| Reset handles after unmount           |    2,763,832 |        282,060 | −89.79% |      7/7 |       235,676 |         219,340 |
| Aborted reads, transport pending      |    5,649,388 |        562,104 | −90.05% |      7/7 |        45,824 |          43,408 |
| Aborted prefetches, transport pending |    5,151,028 |        556,316 | −89.20% |      7/7 |        37,648 |          37,620 |
| Aborted reads, signal also held       |    5,668,096 |      2,900,732 | −48.82% |      7/7 |        45,844 |          43,428 |
| One owner after prefetches settled    |    4,913,140 |         33,872 | −99.31% |      7/7 |        29,824 |          30,072 |
| One remaining shared reader           |      159,348 |         48,096 | −69.82% |      7/7 |        25,336 |          25,048 |

## Reentrant disposal and event cleanup

Control `2e6dd56a`. A 1,000-row keyed list loses its first row and adds a new one. During
cleanup the first row disposes the list and throws. The original error
must reach the caller, all 1,001 cleanups must run and the host must be
empty. We hold the list handle and check weak references to the row
roots and elements. The second case keeps one delegated listener live
while mounting and removing 20,000 pairs of effects and listeners.
Clicks check the surviving listener before and after owner disposal.

| Workload                           | Control held | Candidate held |  Change | Lower in | Control after | Candidate after |
| ---------------------------------- | -----------: | -------------: | ------: | -------: | ------------: | --------------: |
| Disposed list handle               |      260,196 |         86,372 | −66.81% |      7/7 |       102,088 |         100,816 |
| One listener after 20,000 removals |      636,588 |         34,528 | −94.58% |      7/7 |        40,476 |          38,792 |

## Cleanup capacity and update queues

Control `56e61cc7`. Each case creates 40,000 temporary registrations or issues one update
across 40,000 subscribers or sources. The first three keep one working
subscription. The other four dispose the owner after flushing and keep
the module loaded. We check that every subscriber ran exactly twice in
the update cases. A small residual heap delta can come from code or
allocator state even when all effects have stopped.

| Workload                               | Control held | Candidate held |  Change | Lower in | Control after | Candidate after |
| -------------------------------------- | -----------: | -------------: | ------: | -------: | ------------: | --------------: |
| Stop in creation order                 |      281,816 |         12,504 | −95.56% |      7/7 |         2,272 |           1,852 |
| Stop in reverse order                  |      216,368 |         14,876 | −93.12% |      7/7 |         1,784 |           1,720 |
| Partially stop, clear, subscribe again |      369,204 |         14,464 | −96.08% |      7/7 |         8,984 |           8,776 |
| One source, many subscribers           |      175,176 |          1,036 | −99.41% |      5/7 |       175,220 |           1,080 |
| Same update in a transition            |      174,944 |          1,132 | −99.35% |      5/7 |       174,988 |           1,176 |
| Many sources, one subscriber           |      185,172 |          1,216 | −99.34% |      7/7 |       185,216 |           1,260 |
| One subscriber per source              |      359,452 |          1,320 | −99.63% |      7/7 |       359,496 |           1,364 |

## Owners with live registrations

Control `98fadd67`. These cases stop the first half of 40,000 effects or 16,000 listeners.
The cleanup list must still contain exactly one entry per survivor.
The last listener must still work after compaction. Disposal then
removes the remaining entries.

| Workload             | Control held | Candidate held |  Change | Lower in | Control after | Candidate after |
| -------------------- | -----------: | -------------: | ------: | -------: | ------------: | --------------: |
| 20,000 effects left  |    2,277,604 |      2,015,304 | −11.52% |      7/7 |        22,240 |          22,260 |
| 8,000 listeners left |    1,044,740 |        913,784 | −12.53% |      7/7 |        20,988 |          20,828 |

## Row events and reactive stores

Control `f53c7b59`. We keep 40,000 nodes or store proxies alive, then release their owners
or drop the array of proxies. We check 40 pairs of weak references in
each run. All 80 targets must be live during the hold and unreachable
after release. Proxy identity, method receivers, detached method identity
and notifications on key changes are also checked. The last two cases
replace the key of every store in one batch.

| Workload                      | Control held | Candidate held |  Change | Lower in | Control after | Candidate after |
| ----------------------------- | -----------: | -------------: | ------: | -------: | ------------: | --------------: |
| Row handlers                  |    6,302,720 |      5,956,488 |  −5.49% |      7/7 |       514,816 |           7,168 |
| Public `$store` objects       |   12,498,452 |      2,094,756 | −83.24% |      7/7 |       514,152 |         515,016 |
| Runtime `createStore` objects |   12,517,132 |      2,108,492 | −83.16% |      7/7 |       524,776 |         524,244 |
| Runtime Map proxies           |    7,698,832 |      5,135,324 | −33.30% |      7/7 |       517,064 |         515,548 |
| One bound method              |   18,432,200 |      4,508,888 | −75.54% |      7/7 |     1,004,548 |       1,008,976 |
| Four bound methods            |   23,712,012 |     13,311,616 | −43.86% |      7/7 |     1,004,360 |       1,011,684 |
| Observe object keys           |   21,724,884 |     10,822,032 | −50.19% |      7/7 |     1,509,828 |       1,020,212 |
| Observe Map keys              |   13,845,764 |     10,787,676 | −22.09% |      7/7 |     1,501,996 |       1,009,048 |

## Cleanup handles and asynchronous iterators

Control `3706c6a8`. The first five cases register 20,000 callbacks, cleanup handles or async
memos. We count the registrations left on the owner and check that
cleanup runs once. The last three dispose 1,200 async memos immediately
after each iterator yields a 512-element payload. The last value remains
readable on the disposed memo. Only the unresolved promises are kept
alive, and weak references track the memo and payload separately.

| Workload                                 | Control held | Candidate held |  Change | Lower in | Control after | Candidate after |
| ---------------------------------------- | -----------: | -------------: | ------: | -------: | ------------: | --------------: |
| Cleanup callbacks after stopping effects |      915,220 |        652,676 | −28.69% |      7/7 |        27,216 |          27,000 |
| Source cleanups, handles dropped         |    1,377,472 |        585,520 | −57.49% |      7/7 |        25,700 |          26,144 |
| Source cleanups, handles kept            |    1,475,108 |      1,150,244 | −22.02% |      7/7 |        27,628 |          21,968 |
| Live async memos                         |   18,187,716 |     16,667,644 |  −8.36% |      7/7 |        29,256 |          30,072 |
| 10,000 async memos left                  |    9,232,508 |      8,340,748 |  −9.66% |      7/7 |        29,900 |          30,664 |
| Unresolved `return()`                    |    3,754,356 |        164,500 | −95.62% |      7/7 |       100,328 |         103,100 |
| Unresolved `next()`                      |    2,554,068 |        452,532 | −82.28% |      7/7 |       100,360 |         103,132 |
| Both requests unresolved                 |    4,160,276 |        535,920 | −87.12% |      7/7 |       100,328 |         103,100 |

## Transitions and shared requests

Control `c2c7c8c0`. We create 20,000 scopes reading one pending source. Only the pending
case should keep its scopes alive in the candidate. The other cases
withdraw, resolve or cancel those reads. The probe checks completion
counts before and after disposal. The last four cases use 1,200 owners.
The task cases hold the unresolved promise and track the input payload
through a weak reference. The controls case holds the public tuple
returned by `useTransition()` and tracks the disposed root.

| Workload                      | Control held | Candidate held |  Change | Lower in | Control after | Candidate after |
| ----------------------------- | -----------: | -------------: | ------: | -------: | ------------: | --------------: |
| Readers withdrew              |    8,257,300 |        420,116 | −94.91% |      7/7 |       439,692 |         440,060 |
| Source resolved, handles kept |    6,985,044 |      1,953,160 | −72.04% |      7/7 |       433,096 |         435,128 |
| Scopes cancelled              |    6,296,092 |        420,216 | −93.33% |      7/7 |       439,356 |         438,592 |
| All readers still waiting     |    9,425,052 |      5,878,828 | −37.63% |      7/7 |       434,888 |         436,472 |
| Disposed, pending promise     |    3,366,716 |        367,800 | −89.08% |      7/7 |        83,472 |          87,380 |
| Disposed, pending thenable    |    3,588,084 |        541,280 | −84.91% |      7/7 |        83,648 |          88,060 |
| Mounted, pending promise      |    3,738,964 |      1,198,500 | −67.95% |      7/7 |        71,924 |          76,940 |
| Controls held after disposal  |      538,864 |        456,216 | −15.34% |      7/7 |        66,132 |          66,156 |

## Small roots and bulk cleanup

A separate 168 Chrome contexts cover six more workloads against two
controls. The original checkout predates all the work, and the later
control includes the cleanup changes just before the root constructors
changed. Each comparison has its own candidate measurements.

In the first three cases we register five callbacks on each new root
and dispose it immediately. In the last two timing cases we measure
only `clearRoot` after setup. Each subscribed effect also registers
a cleanup callback. We check the expected number of calls in every
sample. Each page runs six warmups, then seven measured batches with
forced collection between them. The table reports the median of seven
page medians in milliseconds, with the number of pairs where the
candidate was faster. These short measurements are sensitive to timer
resolution and JIT compilation. They are separate from the CPU score.

| Workload                           | `0232ad82` (ms) | `388fe8b5` (ms) |  Change | Faster in |
| ---------------------------------- | --------------: | --------------: | ------: | --------: |
| 30,000 isolated roots              |            2.20 |            2.90 | +31.82% |       0/7 |
| 30,000 roots with a mount boundary |            4.90 |            4.60 |  −6.12% |       7/7 |
| 30,000 public roots                |            4.40 |            5.20 | +18.18% |       0/7 |
| Clear 100,000 effects              |            2.40 |            2.50 |  +4.17% |       0/7 |
| Clear 30,000 subscribed effects    |            2.50 |            2.80 | +12.00% |       0/7 |

| Workload                           | `93310d5c` (ms) | `388fe8b5` (ms) |  Change | Faster in |
| ---------------------------------- | --------------: | --------------: | ------: | --------: |
| 30,000 isolated roots              |            7.30 |            2.90 | −60.27% |       7/7 |
| 30,000 roots with a mount boundary |           12.50 |            4.70 | −62.40% |       7/7 |
| 30,000 public roots                |            9.20 |            4.90 | −46.74% |       7/7 |
| Clear 100,000 effects              |            2.50 |            2.50 |   0.00% |       1/7 |
| Clear 30,000 subscribed effects    |            2.80 |            2.90 |  +3.57% |       1/7 |

The last case keeps 16,000 destroyed roots reachable after their five
callbacks have run. We check that every cleanup list is empty. The
table shows the median change in heap bytes before and after dropping
the array of handles, using the same two warmups as the other heap
experiments.

| Control    | Control held | Candidate held |  Change | Lower in | Control after | Candidate after |
| ---------- | -----------: | -------------: | ------: | -------: | ------------: | --------------: |
| `0232ad82` |    2,247,440 |      1,099,036 | −51.10% |      7/7 |        27,392 |          30,988 |
| `93310d5c` |    1,031,840 |      1,099,036 |  +6.51% |      0/7 |        27,792 |          30,988 |

Against the original checkout, holding the destroyed roots used
about half as much memory. The isolated and public root batches each
took under one additional millisecond for 30,000 roots. We retained the
explicit truncation of the cleanup array so a destroyed root can release
its spare capacity. Against the later control, using separate constructors
for roots with and without a boundary shortened all three creation cases,
with a small increase in held memory.

## Reproduce the experiments

Use a checkout containing the listed commits, installed workspace
dependencies and Google Chrome. Run the following from the Fict root.
Only use trusted revisions. The script executes their code in Chrome.

```sh
set -e
probe=scripts/runtime-memory-retention.mjs
output=$(mktemp -d)
node "$probe" --retained 0232ad82 388fe8b5 > "$output/retained.json"
node "$probe" --teardown 2e6dd56a 388fe8b5 > "$output/teardown.json"
node "$probe" --queues 56e61cc7 388fe8b5 > "$output/queues.json"
node "$probe" --partial 98fadd67 388fe8b5 > "$output/partial.json"
node "$probe" --stores f53c7b59 388fe8b5 > "$output/stores.json"
node "$probe" --async 3706c6a8 388fe8b5 > "$output/async.json"
node "$probe" --transitions c2c7c8c0 388fe8b5 > "$output/transitions.json"
node "$probe" --roots 0232ad82 388fe8b5 > "$output/roots.json"
node "$probe" --roots 93310d5c 388fe8b5 > "$output/roots-intermediate.json"
echo "$output"
```

The [archive](./benchmarks/runtime-memory-2026-12-21.tar.gz) includes the
observations under `evidence/memory-2026-12-21/`. Use
`node scripts/runtime-memory-results.mjs` to check them offline.
