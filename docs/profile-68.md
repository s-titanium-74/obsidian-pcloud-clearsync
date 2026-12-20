# Seven changes in a 10,000-file vault

[Issue #68](https://github.com/s-titanium-74/obsidian-pcloud-clearsync/issues/68) investigates the 148 ms increase in the [previous comparison](sync-io.md). This investigation changes the benchmark only. The deployed plugin still persists the scan cache during preview and after verified remote changes.

## Test design

We ran the same seven changes in a disposable Linux/WSL vault on Node 24.16.0 with a mock pCloud service, 200 directories, 10% binary files and no added network delay. Each fresh process ran cold, warm and restarted previews first. The timed operation included preview, plan validation, three uploads, two downloads and two deletions, including one resolved conflict. Every run checked all resulting file hashes on both sides and in the saved baseline, plus five restored backups.

The [trial data](profile-68.csv) label the three cases as follows.

- **old** uses the plugin at `d2422f0`.
- **new** uses the plugin at `8a78bb2`.
- **once** uses the same plugin as **new** with a timing experiment in the harness. During the measured operation, it skips the two optional scan-cache callbacks and retains the final callback. It still performs both scans, all checks and all seven individual mutation checkpoints. The fixture always applies immediately and successfully changes the remote tree.

The order rotated through old/new/once, new/once/old and once/old/new. Times are independent medians of three trials in milliseconds. Restart reconstructs the app and cache maps in the same process using a copy of device storage captured immediately after apply. This prevents the intervening preview from warming the measured restart. The mock does not model a real WebView, mobile storage, process launch, UI or provider latency.

## Results

The additional post-apply cache save explains most of the regression. Moving cache work to the end in the test harness reduced median elapsed time by 209 ms (8.1%) while keeping the request count and recovery behavior in this workload. The 13 ms difference between **once** and **old** is too small to claim a speedup over the older version.

| Metric | Old | New | Once |
| --- | ---: | ---: | ---: |
| Preview and apply (ms) | 2,370 | 2,566 | 2,357 |
| Requests | 149 | 121 | 121 |
| File writes | 27 | 27 | 27 |
| Cache writes | 1 | 2 | 1 |
| All cache callbacks (ms) | 175.8 | 347.6 | 146.2 |
| Preview cache (ms) | 146.6 | 154.1 | 0 |
| Pre-apply cache check (ms) | 29.2 | 38.5 | 0 |
| Post-apply cache (ms) | 0 | 159.6 | 146.2 |
| Local scans (ms) | 1,693.1 | 1,698.4 | 1,699.8 |
| Remote scans (ms) | 132.8 | 148.3 | 137.9 |
| Checkpoint saves (ms) | 25.7 | 46.4 | 45.3 |
| Explicit cumulative diff calculation (ms) | — | 14.3 | 14.2 |
| Full checkpoint validation (ms) | 25.2 | 38.3 | 37.8 |
| Next preview (ms / requests) | 1,189 / 10 | 1,177 / 1 | 1,207 / 1 |
| Restart preview (ms / requests) | 1,337 / 10 | 1,325 / 1 | 1,317 / 1 |
| Downloads on restart | 3 | 0 | 0 |

The earlier comparison showed a 148 ms increase. This repeat showed 196 ms. The extra cache callback took 159.6 ms and overall cache time grew by 171.8 ms. Checkpoint time rose by 20.7 ms. Local scanning accounts for the largest share of elapsed time but changed little. The pre-apply cache check still builds the candidate serialization and computes its digest even when it skips a physical save.

In a [separate instrumented replay](profile-68-cache.csv), we saved the post-apply maps seven times in one process using a temporary source copy. Each timed save had an empty mock storage slot and a fresh app identity. We collected garbage beforehand and reloaded both maps afterward to check entry counts. Timers inside `saveScans` measured these median costs in order.

| Stage | ms |
| --- | ---: |
| Collect rows and estimate encoded sizes | 16.94 |
| Serialize pairs and encode UTF-8 | 8.13 |
| Hash source and check reuse | 3.07 |
| Compress and encode the gzip envelope | 60.86 |
| Hash payload and check prior storage | 2.95 |
| Validate rows and paths | 51.27 |
| Save to mock storage | 1.33 |

Compression and validation dominated this isolated replay. The storage step only serializes into memory. Its cost on a real device will differ. The temporary probes were separate from the nine comparative runs.

The method timers overlap. `cacheTotal` is the sum of the three cache callbacks in each run. `differences` runs inside `checkpoint`. `readBase` includes validation during snapshot loading and when reusing a full checkpoint. `localRead`, `remoteRead` and `recheck` measure store methods during apply and exclude the two scans. Timing noise, including garbage collection, can change individual totals.

## Recommendation

Coalesce optional cache persistence for immediate automatic apply, while keeping the verified final remote entries. A production implementation must keep a save point for preview-only runs, manual review, large plans, pending conflicts, download-only runs and partial failure. The current final callback only fires after a successful run with remote changes. Simply deleting the earlier callbacks globally would leave some runs without persistent scans.

Keep the recovery baseline and backup writes independent of this optimization. Never skip the second scan on a mutating plan. Check cancellation, plugin unload, scope changes and explicit cache clearing before publishing a deferred cache. Test on Windows and Android with realistic network latency before claiming device speedups.

## Reproduce

Use Node 24 and run `npm ci`. Copy the current `scripts/scale.cjs`, `scripts/profile.cjs` and `test/vault.cjs` into both source checkouts. Run the first command on both builds and the second on `8a78bb2` only. Repeat in the order above. Inspect the JSON lines for changed preview and apply, reconciled preview and restart after changes.

```sh
node --expose-gc scripts/scale.cjs 10000 0 --profile
node --expose-gc scripts/scale.cjs 10000 0 --coalesce
```
