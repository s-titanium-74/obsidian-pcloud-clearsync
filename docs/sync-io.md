# Sync time, requests and device writes

## Fast F repeat sync ([#70](https://github.com/s-titanium-74/obsidian-pcloud-clearsync/issues/70))

Compared with `feb42e2`, apply reuses downloaded bytes and [checks upload metadata](cloud.md). The 44-request prototype reused directory IDs after moves. This version resolves paths again, including before staging and immediately before replacement. The seven-change fixture takes 36 listing requests, five sets of three download requests and seven remote mutations.

Run `node --expose-gc scripts/scale.cjs 100 50` three times per build. The fixture has 100 files in two directories, with 50 ms of artificial delay per HTTP request. Seven mutations include three uploads, two downloads and two deletions. Each run checks all final files and restores five backups. Times are medians in milliseconds. Counts are per run.

| Phase | Requests | Time (ms) | Content downloads | File writes | Cache saves |
|---|---:|---:|---:|---:|---:|
| Preview and apply | 121 → 58 | 6,007 → 2,799 | 22 → 5 | 27 → 27 | 2 → 2 |
| Following preview | 1 → 10 | 66 → 219 | 0 → 3 | 0 → 0 | 1 → 1 |
| Both phases | 122 → 68 | 6,073 → 3,021 | 22 → 8 | 27 → 27 | 3 → 3 |

The next preview hashes newly uploaded files before adding them to the verified cache. The combined timings are medians of paired sums. These are simulated requests and local adapter writes. Device performance and actual pCloud latency can differ.

Run `node --expose-gc scripts/scale.cjs 100 0 --io` for a separate operation breakdown. Each row counts HTTP requests with a warm starting cache, except the restart rows which reload saved cache data.

| Operation | Before | Fast F |
|---|---:|---:|
| No changes | 1 | 1 |
| Upload 1 | 27 | 13 |
| Restart preview after 1 upload | 1 | 4 |
| Download 1 | 20 | 9 |
| Upload 100 | 2,502 | 1,102 |
| Restart preview after 100 uploads | 1 | 202 |
| Download 100 | 1,703 | 603 |

## Earlier measurements

See [the follow-up profile](profile-68.md) for the cost of saving the scan cache after seven changes.

[Issue #65](https://github.com/s-titanium-74/obsidian-pcloud-clearsync/issues/65) and [issue #66](https://github.com/s-titanium-74/obsidian-pcloud-clearsync/issues/66) compare `d2422f0` with the optimized implementation. [Per-run results](sync-io.csv) include download counts, state and history writes, and bytes written.

## Measurements

Each cell shows before → after. Time includes preview and apply unless marked preview. Requests count every simulated provider and content-host request, including reads, writes and verification. File writes count adapter text and binary writes, including temporary data, backups, state and history. Cache writes count calls to save the scan cache in device storage. These are logical operations. The CSV reports file bytes separately from the cache and counts the metadata and content payload of a backup separately. They exclude renames, removals, directory creation, settings, UI status and physical disk activity.

### First reconciliation

One run per size with no added network delay. Both sides already have the same files, with no saved baseline or scan cache. Each version verifies the result against the expected hashes after reloading the saved baseline. An empty destination that needs actual uploads is a different workload.

| Files | Time (ms) | Requests | File writes | Cache writes |
| ---: | ---: | ---: | ---: | ---: |
| 100 | 404 → 136 | 302 → 203 | 200 → 2 | 1 → 1 |
| 1,000 | 4,036 → 707 | 3,002 → 2,003 | 2,000 → 2 | 1 → 1 |
| 10,000 | 76,129 → 6,260 | 30,002 → 20,003 | 20,000 → 2 | 1 → 1 |

The two file writes are a full checkpoint and one history summary. At 10,000 files, both builds downloaded all 10,000 files. The new scan checks the second recursive listing against the first instead of issuing 10,000 separate metadata checks. A further listing revalidates the plan before saving.

### Everyday sync

Medians of three fresh 100-file workloads with 2 ms added per request. Each workload warms the cache, applies no changes, then tests one existing binary file followed by 100 existing files (90 Markdown and 10 binary). Restart reconstructs the app, archive and scan maps from device storage. Matching edits change both sides to the same new contents.

| Operation | Time (ms) | Requests | File writes | Cache writes |
| --- | ---: | ---: | ---: | ---: |
| No changes | 34 → 17 | 2 → 1 | 0 → 0 | 0 → 0 |
| Upload 1 | 131 → 112 | 34 → 27 | 4 → 4 | 1 → 2 |
| Restart preview after 1 upload | 26 → 17 | 4 → 1 | 0 → 0 | 1 → 0 |
| Download 1 | 113 → 112 | 20 → 20 | 6 → 6 | 1 → 1 |
| Matching edits to 1 | 44 → 43 | 5 → 5 | 2 → 2 | 1 → 1 |
| Upload 100 | 9,406 → 7,571 | 3,202 → 2,502 | 400 → 400 | 1 → 2 |
| Restart preview after 100 uploads | 290 → 17 | 301 → 1 | 0 → 0 | 1 → 0 |
| Download 100 | 9,043 → 8,951 | 1,802 → 1,703 | 780 → 780 | 1 → 1 |
| Matching edits to 100 | 723 → 298 | 302 → 203 | 200 → 2 | 1 → 1 |

Upload verification populates the cache once per successful run. That costs an extra cache save during upload and avoids fetching the same content at restart. The run still backs up every replaced version. For an existing download the source is checked again after backup and after the write. A new download can reuse the immediately preceding read before writing.

### Large vault with seven changes

Three trials per build with 10,000 files, no added network delay and a mixture of additions, edits, deletions and one conflict. All six runs verified the final 10,000 files and five restores. Median preview plus apply took **2,382 → 2,530 ms** (+6.2%) despite fewer requests (149 → 121). The following preview took 1,198 → 1,173 ms and 10 → 1 requests.

The seven changes retained 27 file writes, including seven state commits and seven history records. File bytes written fell from 1,434,522 to 43,395. State alone went from 1,395,595 to 4,468 bytes. Cache saves increased from one to two during apply and its preview. Additional cache serialization and checkpoint verification are candidates for profiling. This workload does not isolate their cost.

## Windows check

Three consecutive read-only previews on the same two-file Windows vault took 1,697, 496 and 476 ms before and 532, 507 and 493 ms after. Each build started in a fresh Obsidian process with automatic triggers disabled. The repeat previews were similar. A single first preview per build cannot establish a speedup on the real network. These timings exclude application startup. No remote edits were applied.

A read-only `checksumfile` call with the US app-folder grant succeeded but returned no SHA-256. The [provider documentation](https://docs.pcloud.com/methods/file/checksumfile.html) lists SHA-256 for Europe only. At the time of these measurements ClearSync used SHA-256 from file bytes on both regions. It now [compares upload checksums](cloud.md), using SHA-1 in the US. The changes require no new permissions or account-wide event stream.

## Reproduce

Use Node 24 with `npm ci`. Tests here ran on Linux under WSL with Node 24.16.0 and an AMD Ryzen 7 255. Use the same current `scripts/scale.cjs` and `test/vault.cjs` in both checkouts. The baseline ignores the extra cache callback. Run each command in a fresh process. Repeat the final two commands three times. Timing is sensitive to disk load, process scheduling and garbage collection. Some runs overlapped other test processes. Small timing differences should be treated cautiously. The mock has no real bandwidth limits or Android WebView overhead.

```sh
node --expose-gc scripts/scale.cjs 100 0 --initial
node --expose-gc scripts/scale.cjs 1000 0 --initial
node --expose-gc scripts/scale.cjs 10000 0 --initial
node --expose-gc scripts/scale.cjs 100 2 --io
node --expose-gc scripts/scale.cjs 10000
```
