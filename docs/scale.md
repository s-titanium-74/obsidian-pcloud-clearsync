# Sync performance by vault size

These measurements cover [ClearSync at e36fa8a](https://github.com/s-titanium-74/obsidian-pcloud-clearsync/tree/e36fa8a19c16bbd51d0cb08dd0238471422acbcb) using simulated pCloud responses. See [all 54 phase measurements](scale-results-73.csv) and the [comparison with the previous implementation](sync-io.md). Uploads are now [verified by checksum](cloud.md), so the following preview takes one request instead of 10. The tables keep the original measurements.

## What costs data?

A full cache hit still requires a folder listing. In the 10,000-file test, an unchanged preview made one request and received 1.64 MB of metadata. Twenty such checks would receive about 33 MB of uncompressed listings. On a metered connection, consider manual checks or a longer [sync interval](modes.md#trigger-options).

| Files | First reconciliation | Unchanged preview | Seven changes | Following preview |
| ---: | ---: | ---: | ---: | ---: |
| 100 | 309 KB | 16 KB | 211 KB | 33 KB |
| 1,000 | 3.10 MB | 162 KB | 526 KB | 179 KB |
| 10,000 | 31.03 MB | 1.64 MB | 3.71 MB | 1.66 MB |

Each cell sums the simulated JSON response bodies and file bytes uploaded and downloaded. KB and MB are decimal. These values exclude HTTP headers, form overhead, request parameters, compression and transport costs. The fixture uses short paths and small attachments. Actual mobile data use depends on the files, network and provider.

## Requests and writes

| Phase | 100 files | 1,000 files | 10,000 files | File writes | Cache saves |
| --- | ---: | ---: | ---: | ---: | ---: |
| First reconciliation | 203 | 2,003 | 20,003 | 2 | 1 |
| Cold preview | 202 | 2,002 | 20,002 | 0 | 1 |
| Unchanged preview | 1 | 1 | 1 | 0 | 0 |
| Restart preview | 1 | 1 | 1 | 0 | 0 |
| Seven changes | 58 | 58 | 58 | 27 | 2 |
| Following preview | 10 | 10 | 10 | 0 | 1 |

The three vault columns count HTTP requests to the simulated API and content hosts. The two write columns apply to every size. File writes count logical adapter writes, including history, checkpoints, temporary data and recovery copies. Cache saves count separate calls to device storage. Neither measures physical disk activity.

- **First reconciliation** starts with identical files on both sides, no saved baseline and no cache. ClearSync downloads each remote file for hashing and saves the matching state. Copying a new vault to an empty folder is a different workload.
- **Cold, unchanged and restart previews** start from an existing baseline. The cold preview fills the cache. The unchanged preview reuses it. Restart recreates the app, archive and cache objects in the same process. All entries fit in the saved cache here. Longer paths or missing compression support can cause extra reads. See [cache behavior](performance.md).
- **Seven changes** includes preview and apply for three uploads, two downloads and two deletions, including one resolved conflict. They touch the same folder at the same depth in every run. Deeper paths, larger files or missing provider metadata can increase request counts.
- **Following preview** reads back three [uploads checked by metadata](cloud.md). The two phases together cost 68 requests. The harness checked all final files and restored five backups in every seeded run.

## Elapsed time and peak memory

Median of three runs per size and workload. The mock server adds **zero network delay**. These times show local processing costs. They cannot predict actual pCloud sync times. For the effect of adding 50 ms per request, see the [latency comparison](sync-io.md).

| Phase | 100 files | 1,000 files | 10,000 files |
| --- | ---: | ---: | ---: |
| First reconciliation | 116 ms | 694 ms | 6,016 ms |
| Cold preview | 99 ms | 570 ms | 4,937 ms |
| Unchanged preview | 15 ms | 114 ms | 1,061 ms |
| Restart preview | 16 ms | 131 ms | 1,206 ms |
| Seven changes | 136 ms | 359 ms | 2,547 ms |
| Following preview | 15 ms | 121 ms | 1,191 ms |
| Peak RSS, initial process | 89 MiB | 120 MiB | 395 MiB |
| Peak RSS, seeded process | 93 MiB | 139 MiB | 397 MiB |

Peak resident memory includes Node.js, the mock server and the test harness for the entire process. The CSV repeats the seeded process peak on each of its five phase rows. Android memory use and local hashing costs require [device testing](verification.md#large-vault-checks-before-claiming-support).

## Reproduce the measurements

Run `npm ci` first. These trials used Linux, Node.js 24.16.0 and an AMD Ryzen 7 255. Each invocation creates a temporary vault with 50 files per folder. Every tenth file is a 16 KiB binary attachment. The rest are Markdown notes. The first command in the inner loop runs the initial workload. The second seeds the baseline and runs the remaining phases in order.

```sh
for trial in 1 2 3; do
  for files in 100 1000 10000; do
    node --expose-gc scripts/scale.cjs "$files" 0 --initial
    node --expose-gc scripts/scale.cjs "$files" 0
  done
done
```

## Historical comparisons

<details>
<summary>Earlier cache, checkpoint and pre-beta measurements</summary>

The following results describe older builds. Use the tables above for the current implementation.

Run `npm ci` first. Each command uses a fresh process and a temporary vault.

```sh
node --expose-gc scripts/scale.cjs 1000 0 --initial
node --expose-gc scripts/scale.cjs 1000
node --expose-gc scripts/scale.cjs 10000
```

To repeat the baseline, extract the trusted revision with `git archive d68f3b0` into a separate directory, install its dependencies and copy the current `scripts/scale.cjs` and `test/vault.cjs` into that checkout. Repeat each command three times. The initial mode was added for this comparison. Original seeded baseline runs used the earlier harness with the same workload and timing boundaries.

The temporary local filesystem holds 50 files per folder, including 10% 16 KiB binary files. The simulated pCloud API adds no network latency. Initial reconciliation starts with identical trees and no baseline, then previews and applies the plan to record every file. It measures no first-time uploads. The other runs seed a synchronized baseline in one write. Cold preview has no cached hashes. Restart reconstructs the app, archive and scan state in the same process. Each seven-change run includes additions, edits, deletions and a conflict. The harness checks the final files on both sides and verifies five restored backups per run.

### Results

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

### Interpreting the measurements

- At 10,000 files the restart preview went from 13,645 requests and 4,548 downloads to one recursive list and zero downloads. All 10,000 local and remote entries fit in the same 1 MiB budget. The previous build kept 5,452 remote entries and no local entries. At 1,000 files both builds needed just one restart request.
- Seven changes still needed 149 simulated requests and 26 downloads for checks and transfers. At 10,000 files the seven state writes fell from 9,745,972 bytes to 1,395,595 bytes. Initial reconciliation at 1,000 files wrote 11,588,880 bytes instead of 69,795,500 across 1,000 commits. Counts exclude history, recovery copies and cache storage. See [checkpoint compatibility](recovery.md#checkpoint-compatibility).
- Compression adds work when first saving a large cache or rebuilding it after changes. Repeat downloads depend on path lengths, metadata, content similarity, the storage quota and WebView compression support. Mobile can still hash the entire local tree. The results do not predict real pCloud transfer times or Android memory use. Follow the [device checklist](verification.md#large-vault-checks-before-claiming-support) before claiming support for large vaults.
- Immediately after applying changes, the next preview took 4 ms longer at 1,000 files and 63 ms longer at 10,000. Both builds downloaded three files for that preview. Median peak RSS for the seeded 10,000-file process was 432 MiB before and 394 MiB after.

### Small vault control

Run `node scripts/benchmark.cjs d68f3b0 3 2 5` with the trusted baseline available in Git. This separate 100-file workload adds 2 ms per simulated request and alternates version order. Each median includes preview and apply. Cold sync took 595.5 → 596.8 ms, warm sync 36.1 → 30.6 ms, restart sync 33.3 → 33.8 ms and one local edit 121.8 → 122.8 ms. Small vaults already fit in the plain cache.

### Pre-beta workload check (#61)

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

</details>
