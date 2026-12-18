# Measuring sync time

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

Run `node scripts/benchmark.cjs c7768ea 3 2 5` and repeat with the last argument set to `50`. The arguments select the baseline, trials, mock latency per request in milliseconds and number of direct subfolders below the root. The fixture sizes are 570,000 and 580,000 bytes per side respectively. The harness checks the resulting files, history, state and backups. Times are independent medians in milliseconds across three trials on Node 24.16.0. Counts include both preview and apply.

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

The plugin keeps paths, metadata and verified SHA-256 versions in memory for the active vault, app key, region, account and root. Changing scope, reconnecting, disconnecting, selecting a folder or unloading clears the maps. Reload the plugin to force a cold scan. No file bodies are cached.

- Desktop scans list each directory once and read up to four files at a time. Reuse requires matching native device and file IDs, size, modification and change times, and adapter modification time. Mobile and coarse or incomplete change timestamps force fresh hashing.
- Remote scans list every included directory. Reuse requires matching path, file and parent IDs, size, modification time and exact [pCloud content hash](https://docs.pcloud.com/structures/metadata.html). The parser preserves 64-bit integer digits. New downloads require matching size and a subsequent metadata check. Batches allow three downloads and 24 MiB of declared file sizes combined. Larger files run alone. Full buffers, hashing copies and native transport overhead can exceed that budget.
- Each successful scan replaces its map. Failed scans stop planning. Metadata reuse assumes the filesystem and provider report changes reliably. A collision or unchanged metadata after an edit could leave a preview stale. Apply rebuilds the plan from fresh listings and reuses matching hashes. Mutation checks read current content directly and overwrites and deletions still require a verified backup. Housekeeping reads history records only when expiring backups.

The [pCloud diff API](https://docs.pcloud.com/methods/general/diff.html) offers account events with a cursor. Using it would require validating app-folder visibility, handling moves across the selected root and recovering from compacted history. We kept complete folder listings for deletion detection and deferred cursor support.
