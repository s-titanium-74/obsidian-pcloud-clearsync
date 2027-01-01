# Measuring sync time

See [sync time, requests and writes](sync-io.md) for the latest simulation.

## Windows comparison after the large-vault changes

For [#54](https://github.com/s-titanium-74/obsidian-pcloud-clearsync/issues/54), we alternated the two test packages on Windows for three normal application launches each. The same dedicated pCloud app folder and vault held two unchanged files. Each launch ran one startup preview followed by one repeat preview via the scheduled sync handler in the same process. Manual review was enforced and the other automatic triggers were disabled. Both builds started with a populated cache.

| Build | Startup previews (ms) | Median (ms) | Repeat previews (ms) | Median (ms) |
| --- | --- | ---: | --- | ---: |
| d68f3b06 | 564 / 499 / 493 | 499 | 487 / 485 / 481 | 485 |
| 7edb1e19 | 493 / 517 / 503 | 503 | 469 / 499 / 749 | 499 |

The plugin's own timer covers loading the scan cache when needed, checking the trees and preparing the result. App launch, waiting for a trigger and applying a plan are excluded. All 12 checks reported no changes and two cache hits per side. No plan was applied. The original plugin files and preferences were restored and verified after normal exit.

Neither median improved in this small sample. The startup difference was 4 ms and the repeat difference was 14 ms, both smaller than the observed variation. Both builds already cached every file. The [10,000-file simulation](scale.md) exercises cache overflow and checkpoint writes, which this test never reached. Network latency was uncontrolled. Android and production app validation remain open.

## First sync after restarting Obsidian

### Windows desktop

We closed Obsidian normally, confirmed the Windows processes exited and reopened the same test vault three times per build. Startup checks were enabled in manual review mode. The two files and selected pCloud folder were unchanged across launches. Each build had already scanned the vault before the measured restarts.

Elapsed time starts at the scheduled sync trigger and ends when the plugin records the review result. This includes cache restoration and the remote listing. It excludes application launch, user review and applying changes. No sync plan was applied. All six launches returned a pending review.

| Build | Three first checks after restart | Median |
| --- | --- | ---: |
| dbede4b | 1,605 / 1,541 / 1,594 ms | 1,594 ms |
| Persistent cache | 547 / 545 / 536 ms | 545 ms |

The median fell by 66%. WebView resource timings showed one folder listing and two file metadata rechecks per baseline run, and one listing without file rechecks after the change. Native downloads are outside the WebView resource log. Real latency varies. Android was not measured.

### Reproducible restart with 100 files

Run `npm ci` and `node scripts/benchmark.cjs dbede4b 3 2 5` with Node 24, Git, tar and the baseline commit available. The benchmark uses a temporary desktop vault with 100 files in five subfolders (570,000 bytes per side) and 2 ms delay per mock request. After the initial and warm syncs it replaces the app, adapter, engine, stores and in-memory maps. Only the serialized device storage and existing vault, archive and mock pCloud data survive. The timer includes cache loading and saving. The harness verifies sync decisions, file contents, history, saved state and recovery backups.

| Scenario | Median preview in ms, before → after | Median preview plus apply in ms, before → after | Requests before → after | File downloads before → after |
| --- | ---: | ---: | ---: | ---: |
| First sync with empty cache | 284.0 → 290.9 | 588.9 → 593.1 | 302 → 302 | 100 → 100 |
| Repeat without edits | 15.7 → 14.6 | 32.0 → 32.1 | 2 → 2 | 0 → 0 |
| Restart without edits | 288.5 → 17.2 | 304.4 → 35.4 | 302 → 2 | 100 → 0 |
| One subsequent local edit | 16.1 → 17.0 | 119.5 → 121.6 | 34 → 34 | 6 → 6 |

These are independent medians across three trials on Node 24.16.0. The restart benefit depends on having a usable cache. The first sync still has to verify the files, and cache validation and serialization add some work.

## Recursive listing compared with c7768ea

Both builds use the same hash caches. The change in this comparison is how the plugin retrieves folder metadata. A normal scan now requests the selected subtree once. Preview and apply each scan separately. Direct checks before mutations still use individual folder listings.

### Windows with an app-folder grant

A separate API probe compared three ordinary folder requests (1,499 ms combined) with one recursive request (506 ms). Both returned equivalent entries for a root containing two files and a temporary pair of nested empty folders.

For the plugin comparison, each build started with empty scan maps and the same layout. We timed the command through the appearance of the Apply button inside Obsidian, polling at 10 ms intervals. Every review showed one pending upload and one unchanged file. Each preview was cancelled before applying. The temporary folders were removed after each test and the root listing was checked against its initial state.

| Build | First preview | Five repeat previews | Repeat median |
| --- | ---: | --- | ---: |
| c7768ea | 2,481 ms | 1,439 / 1,523 / 1,502 / 1,463 / 1,462 ms | 1,463 ms |
| Recursive | 1,246 ms | 494 / 581 / 500 / 491 / 502 ms | 500 ms |

The repeat median fell by 66%. The first preview is a single observation. Network conditions and OS caches were uncontrolled. The Windows measurements exclude apply time.

### Mock pCloud with 100 files

Check out `dbede4b` for this historical comparison. Run `node scripts/benchmark.cjs c7768ea 3 2 5` and repeat with the last argument set to `50`. The arguments select the baseline, trials, mock latency per request in milliseconds and number of direct subfolders below the root. The fixture sizes are 570,000 and 580,000 bytes per side respectively. The harness checks the resulting files, history, state and backups. Times are independent medians in milliseconds across three trials on Node 24.16.0. Counts include both preview and apply.

| Subfolders | Scenario | Preview before → after | Total before → after | Listing calls before → after | All requests before → after |
| ---: | --- | ---: | ---: | ---: | ---: |
| 5 | First sync | 302.9 → 292.9 | 637.7 → 604.9 | 12 → 2 | 312 → 302 |
| 5 | No edits | 26.9 → 15.5 | 56.3 → 31.4 | 12 → 2 | 12 → 2 |
| 5 | One local edit | 28.1 → 16.2 | 142.6 → 119.6 | 24 → 14 | 44 → 34 |
| 50 | First sync | 409.7 → 303.6 | 885.4 → 606.9 | 102 → 2 | 402 → 302 |
| 50 | No edits | 141.4 → 27.9 | 287.8 → 60.4 | 102 → 2 | 102 → 2 |
| 50 | One local edit | 142.6 → 30.4 | 370.0 → 154.4 | 114 → 14 | 134 → 34 |

The recursive build issued two recursive calls in every scenario. The edited file required twelve additional ordinary listing calls for transfer and safety checks. Large trees still require downloading and parsing all metadata. These simulated timings do not predict real network throughput or Android performance.

## Historical hash cache comparison at c7768ea

### Windows preview

A Windows test vault had two files with one pending upload and one unchanged file throughout. The timer ran inside Obsidian from the sync command to a review dialog with the Apply button, polling every 10 ms. Each preview was cancelled before applying. The figures exclude CLI startup and user interaction.

| Build | First measured preview | Three repeat previews | Repeat median |
| --- | ---: | --- | ---: |
| d3231d2 | 3,151 ms | 2,254 / 2,183 / 2,225 ms | 2,225 ms |
| Optimized | 1,797 ms | 195 / 829 / 186 ms | 195 ms |

The optimized first run started with empty scan maps. The baseline has no scan cache. Network connections and OS caches were uncontrolled. This small sample measures interactive preview latency only. It gives no estimate for Android or large transfers.

### Reproducible preview and apply

Check out `c7768ea` to reproduce this earlier comparison. Run `npm ci` and `node scripts/benchmark.cjs d3231d2 3 2` with Node 24, Git, tar and the baseline revision available locally. Use trusted revisions only. The last two arguments set the trial count and simulated delay in milliseconds per request.

Each trial creates a disposable desktop vault and mock pCloud with 100 identical local/remote file pairs in five subfolders (570,000 bytes per side). The first run establishes the baseline, the second repeats without edits and the third uploads one local edit. The harness checks plans, resulting contents, saved state, history and the backup after replacement. It alternates implementation order across trials.

Medians from three trials on Node 24.16.0 with 2 ms per mock request follow. Total time includes preview and application with revalidation. Request counts include metadata, link and content calls. Downloads count file bodies only.

| Scenario | Baseline total | Optimized total | Requests before → after | Downloads before → after |
| --- | ---: | ---: | ---: | ---: |
| First sync | 1,908.4 ms | 607.4 ms | 612 → 312 | 200 → 100 |
| Repeat without edits | 1,632.9 ms | 55.1 ms | 612 → 12 | 200 → 0 |
| One local edit | 1,708.0 ms | 139.5 ms | 644 → 44 | 206 → 6 |

Real latency, bandwidth, storage speed, file sizes and directory count affect these times. The harness prints per-trial preview and apply times, bytes and local reads. The mock excludes UI and real network overhead.

## What gets reused

Each validated scan can save paths, file metadata and verified SHA-256 versions in Obsidian’s device-local storage for this vault. The cache contains no file bodies or access tokens. Paths and metadata are unencrypted. One active scope covers the app key, region, account and selected root. Reconnecting, disconnecting or choosing a folder clears the cache. Unloading releases the in-memory maps and keeps the saved copy.

Use **ClearSync for pCloud: Clear scan cache** to force a fresh scan. This leaves sync history, backups, the baseline and credentials intact. The next scan repopulates the cache. Clearing the cache does not start a sync or change the application mode.

The serialized payload has a 1 MiB UTF-8 limit. Larger caches pair local and remote rows by path and try gzip when the WebView supports compression and decompression. Expanded data is bounded at 6 MiB and 40,000 pairs. Automatic runs that apply changes immediately save the cache once, at the end or after a failure. A scan that downloaded more than 16 files is saved right away, so closing the app during apply does not lose those results. Manual review saves after each scan. Cancelling before the save leaves the previous copy in place. Unchanged scans can skip compression after checking both the input digest and the saved payload. When the combined data does not fit, the plugin tries compressed remote rows or falls back to a bounded plain cache. See the [scale comparison](scale.md). Remote entries take priority because they cost extra network requests. Entries that do not fit require fresh reads after restart. A schema version, scope check, SHA-256 checksum and entry validation protect against accidental corruption. This assumes trusted device storage. The checksum cannot authenticate data against an attacker with write access. Missing, incompatible or invalid data causes cold scans. If storage is unavailable or full, sync can continue with in-memory hashes.

A preview scans the vault and pCloud at the same time. If one scan fails, ClearSync cancels the other and waits for it to stop. Local files and downloads can then be in memory together. Apply skips the second scan only when all files and the baseline already agree. After a successful run with remote mutations, ClearSync drops deleted entries and [metadata-only uploads](cloud.md) from its saved cache. The next scan reads those uploads once. Local downloads may still need a fresh read on the next scan.

- Desktop scans list each directory once and read up to 16 files at a time, four on mobile. File contents held by these reads total at most 24 MiB, and a larger file is read alone. Reuse requires matching native device and file IDs, size, modification and change times, and adapter modification time. Mobile and coarse or incomplete change timestamps force fresh hashing.
- Remote scans list every included directory. Reuse requires matching path, file and parent IDs, size, modification time and exact [pCloud content hash](https://docs.pcloud.com/structures/metadata.html). The parser preserves 64-bit integer digits. Downloads require matching size and a subsequent metadata check. On a complete recursive scan with reliable keys for every file, at least 16 cache misses and at least half the files missing from cache, one more listing verifies the entire eligible file set after reading. A changed path, identity, version or file count invalidates that scan. Smaller or sparse scans, fallback traversal and transfers during apply use individual file checks. Scans run up to six downloads at once, holding at most 24 MiB of declared file sizes combined. The next file starts as soon as a slot is free. Larger files run alone. After HTTP 429, a server error or a broken connection, the scan halves the number of parallel downloads, pauses briefly and retries the file. It stops when a file fails while downloading alone. Timeouts are not retried. Full buffers, hashing copies and native transport overhead can exceed that budget.
- A complete remote cache hit preserves the saved order even if the listing is reordered. Failed scans stop planning. Metadata reuse assumes the filesystem and provider report changes reliably. A collision or unchanged metadata after an edit could leave a preview stale. Apply rebuilds the plan from fresh listings and reuses matching hashes. Scans can keep up to 256 downloaded file bodies totaling at most 8 MiB in memory for the following apply. Apply works on up to three files at once, limited to 24 MiB of declared local and remote sizes combined. Larger files run alone. It keeps the contents of the files in progress, so later checks need no further download. Replacing local files, backups, checkpoints and history writes still happen one at a time. Reuse requires a fresh path lookup with matching metadata. The store releases each file's contents when its step finishes and everything else when apply ends. Overwrites and deletions still require a verified backup. Housekeeping reads history records only when expiring backups.

The [pCloud diff API](https://docs.pcloud.com/methods/general/diff.html) offers account events with a cursor. Using it would require validating app-folder visibility, handling moves across the selected root and recovering from compacted history. We kept complete folder listings for deletion detection and deferred cursor support.
