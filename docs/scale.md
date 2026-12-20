# Large vault simulation

See [the latest comparison](sync-io.md) for request, time and write counts. Historical measurements below describe their respective builds.

Run `npm ci` first. Each command uses a fresh process and a temporary vault.

```sh
node --expose-gc scripts/scale.cjs 1000 0 --initial
node --expose-gc scripts/scale.cjs 1000
node --expose-gc scripts/scale.cjs 10000
```

To repeat the baseline, extract the trusted revision with `git archive d68f3b0` into a separate directory, install its dependencies and copy the current `scripts/scale.cjs` and `test/vault.cjs` into that checkout. Repeat each command three times. The initial mode was added for this comparison. Original seeded baseline runs used the earlier harness with the same workload and timing boundaries.

The temporary local filesystem holds 50 files per folder, including 10% 16 KiB binary files. The simulated pCloud API adds no network latency. Initial reconciliation starts with identical trees and no baseline, then previews and applies the plan to record every file. It measures no first-time uploads. The other runs seed a synchronized baseline in one write. Cold preview has no cached hashes. Restart reconstructs the app, archive and scan state in the same process. Each seven-change run includes additions, edits, deletions and a conflict. The harness checks the final files on both sides and verifies five restored backups per run.

## Results

Median milliseconds across three fresh processes per version on Linux under WSL, Node 24.16.0, AMD Ryzen 7 255. The baseline is `d68f3b0`. Positive percentages in the last column mean less time. Small differences can be machine noise. [Per-trial timings and counts](scale-results.csv) include process peak RSS for the whole run, including the simulated server.

| Files | Operation | Before (ms) | After (ms) | Time saved |
| ---: | --- | ---: | ---: | ---: |
| 1,000 | Initial reconciliation | 4,549 | 3,973 | 12.7% |
| 1,000 | Cold preview | 613 | 595 | 2.9% |
| 1,000 | Warm preview | 115 | 113 | 1.7% |
| 1,000 | Restart preview | 134 | 127 | 5.2% |
| 1,000 | Changed preview and apply | 371 | 329 | 11.3% |
| 1,000 | Reconciled preview | 117 | 121 | -3.4% |
| 10,000 | Cold preview | 4,992 | 4,975 | 0.3% |
| 10,000 | Warm preview | 1,122 | 1,056 | 5.9% |
| 10,000 | Restart preview | 4,234 | 1,197 | 71.7% |
| 10,000 | Changed preview and apply | 2,482 | 2,373 | 4.4% |
| 10,000 | Reconciled preview | 1,145 | 1,208 | -5.5% |

## Interpreting the measurements

- At 10,000 files the restart preview went from 13,645 requests and 4,548 downloads to one recursive list and zero downloads. All 10,000 local and remote entries fit in the same 1 MiB budget. The previous build kept 5,452 remote entries and no local entries. At 1,000 files both builds needed just one restart request.
- Seven changes still needed 149 simulated requests and 26 downloads for checks and transfers. At 10,000 files the seven state writes fell from 9,745,972 bytes to 1,395,595 bytes. Initial reconciliation at 1,000 files wrote 11,588,880 bytes instead of 69,795,500 across 1,000 commits. Counts exclude history, recovery copies and cache storage. See [checkpoint compatibility](recovery.md#checkpoint-compatibility).
- Compression adds work when first saving a large cache or rebuilding it after changes. Repeat downloads depend on path lengths, metadata, content similarity, the storage quota and WebView compression support. Mobile can still hash the entire local tree. The results do not predict real pCloud transfer times or Android memory use. Follow the [device checklist](verification.md#large-vault-checks-before-claiming-support) before claiming support for large vaults.
- Immediately after applying changes, the next preview took 4 ms longer at 1,000 files and 63 ms longer at 10,000. Both builds downloaded three files for that preview. Median peak RSS for the seeded 10,000-file process was 432 MiB before and 394 MiB after.

## Small vault control

Run `node scripts/benchmark.cjs d68f3b0 3 2 5` with the trusted baseline available in Git. This separate 100-file workload adds 2 ms per simulated request and alternates version order. Each median includes preview and apply. Cold sync took 595.5 → 596.8 ms, warm sync 36.1 → 30.6 ms, restart sync 33.3 → 33.8 ms and one local edit 121.8 → 122.8 ms. Small vaults already fit in the plain cache.

## Pre-beta workload check (#61)

One fresh Linux/WSL process per workload on Node 24.16.0 and AMD Ryzen 7 255, using the sync implementation at `a66dcd9` and the updated vault fixture. Run both commands for each size, substituting 100, 1000 or 10000 for N.

```sh
node --expose-gc scripts/scale.cjs N 0 --initial
node --expose-gc scripts/scale.cjs N
```

Times are milliseconds. The initial run reconciles identical trees without a baseline, including history and checkpoint writes. It does not measure uploading a vault. Restart reconstructs plugin state. The changed column includes preview and apply. Peak RSS in MiB includes the mock server and is shown for initial and seeded runs respectively.

| Files | Initial | Cold preview | Warm preview | Restart preview | Seven changes | Next preview | Peak RSS |
| ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| 100 | 410 | 102 | 16 | 16 | 145 | 15 | 90 / 92 |
| 1,000 | 3,891 | 594 | 112 | 126 | 360 | 119 | 133 / 136 |
| 10,000 | 76,592 | 5,139 | 1,071 | 1,208 | 2,396 | 1,203 | 363 / 395 |

Initial runs used 302, 3,002 and 30,002 requests. Each warm and restart preview made one recursive listing and zero downloads. Each seven-change run used 149 requests and 26 downloads. All final files and five restores per seeded run passed verification. The 10,000-file initial run made 10,000 state writes totaling 146,490,270 bytes. Profile initial checkpoint and history costs before changing the recovery guarantees. There was no simulated network delay. These single samples are workload checks, not performance guarantees.

A separate 100-file control compared `a66dcd9` with the safety changes using `node scripts/benchmark.cjs a66dcd9 3 2 5`. Median preview plus apply times in milliseconds were 604.4 → 599.0 cold, 34.3 → 33.7 warm, 33.5 → 33.4 after restart and 118.7 → 123.0 for one local edit. Request counts were unchanged. The local edit exercises upload, so this control does not quantify Markdown download cost.
