# Measuring sync time

## Windows preview

A Windows test vault had two files with one pending upload and one unchanged file throughout. The timer ran inside Obsidian from the sync command to a review dialog with the Apply button, polling every 10 ms. Each preview was cancelled before applying. The figures exclude CLI startup and user interaction.

| Build | First measured preview | Three repeat previews | Repeat median |
| --- | ---: | --- | ---: |
| d3231d2 | 3,151 ms | 2,254 / 2,183 / 2,225 ms | 2,225 ms |
| Optimized | 1,797 ms | 195 / 829 / 186 ms | 195 ms |

The optimized first run started with empty scan maps. The baseline has no scan cache. Network connections and OS caches were uncontrolled. This small sample measures interactive preview latency only. It gives no estimate for Android or large transfers.

## Reproducible preview and apply

Run `npm ci` and `node scripts/benchmark.cjs d3231d2 3 2` with Node 24, Git, tar and the baseline revision available locally. Use trusted revisions only. The last two arguments set the trial count and simulated delay in milliseconds per request.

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
