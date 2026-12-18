# Large vault simulation

After `npm ci`, run each size in a fresh process.

```sh
node --expose-gc scripts/scale.cjs 1000
node --expose-gc scripts/scale.cjs 10000
```

The harness uses a temporary local filesystem and simulated pCloud with zero added latency. It creates 50 files per folder, including 10% 16 KiB binary files. It seeds an already synchronized baseline in one write. A cold preview starts without cached hashes. This excludes the cost of first-time transfers and per-file baseline commits. Restart reconstructs the scan state from persistent storage within the process.

## One run on Linux under WSL

Node 24.16.0 on an AMD Ryzen 7 255. Each cell gives elapsed milliseconds, simulated requests and file downloads. Network latency and Obsidian UI costs are excluded.

| Phase | 1,000 files | 10,000 files |
| --- | ---: | ---: |
| Cold preview | 583 / 3,001 / 1,000 | 5,008 / 30,001 / 10,000 |
| Warm preview | 114 / 1 / 0 | 1,157 / 1 / 0 |
| Restart preview | 131 / 1 / 0 | 4,349 / 13,645 / 4,548 |
| Preview and apply seven changes | 347 / 149 / 26 | 2,587 / 149 / 26 |
| Reconciled preview | 117 / 10 / 3 | 1,196 / 10 / 3 |

Each run checked the final files on both sides after additions, edits, deletions and a conflict. All five recovery copies per run restored correctly. Peak process RSS including the mock was 140 MiB and 431 MiB respectively. The seven changes wrote 976,372 and 9,745,972 bytes of archive state respectively.

The smaller cache retained all local and remote entries in 378,842 bytes. At 10,000 files the [1 MiB cap](performance.md) retained 5,452 remote entries and no local entries in 1,048,451 bytes. This forced all local reads and 4,548 repeat downloads after restart. File names and metadata affect how many entries fit. See [issue #49](https://github.com/s-titanium-74/obsidian-pcloud-clearsync/issues/49). Avoid large vaults during testing, especially on mobile or metered connections.
