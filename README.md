# ClearSync for pCloud

ClearSync is an experimental bidirectional sync plugin for Obsidian. It previews changes between a vault and a pCloud folder, records decisions and makes local recovery copies before replacement or deletion.

**Use only disposable test vaults and test accounts.** Windows testing is partial. Android verification, provider polling guarantees and production permissions are pending. Sync is disabled on iOS. No public release is available. The minimum target is Obsidian 1.11.5. Community-directory submission is outside this preview.

## Personal use across devices

ClearSync is designed for one person syncing one device at a time. **Wait for sync to finish before editing the same file or starting a sync on another device.** Keep other sync tools off for this vault.

If another device or app saves a file after ClearSync’s final check but before a replacement or deletion, that edit can be lost without a conflict prompt. The recovery copy contains only the earlier version. This can also happen when another app saves a local file while ClearSync is deleting it. See [known limitation #62](https://github.com/s-titanium-74/obsidian-pcloud-clearsync/issues/62).

## Try the preview

1. Follow the [installation guide](docs/manual-install.md) to install a configured build. A source build without a public app key cannot connect.
2. Open **Settings → ClearSync for pCloud → Connect**. Review the browser consent screen, approve access and return to Obsidian.
3. Select **Choose** and open a disposable folder or select **New folder**. The picker shows the location in pCloud Drive under `/Applications/<app folder>`. Creating a folder changes pCloud immediately. Check the path and ID before selecting **Use this folder**. The whole eligible vault participates. Switching folders keeps the previous folder's history separate.
4. Select an [application mode](docs/modes.md) before running **ClearSync for pCloud: Sync**. New setups apply non-conflicting changes immediately, including deletions. Existing settings retain manual review. Choose **Manual review** to preview everything before applying. Optional automatic triggers start disabled. Closing a review leaves completed changes in place.
5. Check the desktop status bar, mobile ribbon or **Show status** command for [pending changes](docs/modes.md#status-and-settings). Click a review notice or the desktop status bar to inspect a fresh plan before applying anything. Remote changes are detected on the next scan. For timing diagnostics, enable [Debug mode](docs/modes.md#debug-mode) under **Advanced**.
6. Check **History and recovery**. View small text backups or restore a separate copy. Disconnect clears local credentials. Revoke access separately in pCloud.

![A conflicting note with local and pCloud edits highlighted](docs/review.png)

The plugin rendered this example with synthetic notes in a minimal browser host. Appearance varies by Obsidian theme.

## What sync does

- A first sync copies files unique to either side. Subsequent runs use content hashes and the last successful state. A deletion propagates when the survivor is unchanged. An edit takes precedence over a simultaneous deletion when resolving automatically.
- Review conflicts individually or in bulk. Choose the device or pCloud version, compare small text files or defer. Automatic policies can prefer a side or use the newer or older modification time. Time-based policies defer ties and unknown times.
- Hidden paths and the vault configuration directory are excluded. All other eligible files, including attachments, participate. Use a dedicated vault. Avoid symbolic links.
- Each preview requests the selected pCloud folder tree in one call, with a per-folder fallback. Scans can [reuse verified hashes](docs/performance.md) for unchanged files across restarts. Paths and metadata are saved locally. Use **ClearSync for pCloud: Clear scan cache** to force fresh reads on the next sync. During sync, ClearSync can [verify uploads by metadata](docs/cloud.md) and read their contents on the next scan. Start with a small test tree. Failed listings and unsafe paths stop the run.
- Large changes require extra confirmation. [Interrupted local replacements](docs/recovery.md#interrupted-local-replacements) can be recovered on plugin load, even while disconnected. Existing Markdown notes update in place, including open tabs. If a note has unsaved edits, ClearSync defers that change and continues with other files. Save the note and sync again. Backups are unencrypted local files, retained for 30 days by default with a 1 GiB limit per scope. ClearSync sends no telemetry.

See [sync rules and limits](docs/sync.md), [backup storage](docs/recovery.md), [connection and network destinations](docs/cloud.md), [device tests and troubleshooting](docs/verification.md), and [the OAuth PoC](poc/oauth/README.md).

## Privacy and limits

You need a pCloud account. Authorization opens at `my.pcloud.com`. The plugin uses HTTPS to send files and metadata to the regional API at `api.pcloud.com` or `eapi.pcloud.com` and downloads from pCloud content servers. Check that consent limits access to the dedicated app folder. Folder selection controls which files sync within that grant.

Obsidian SecretStorage holds the access token. Other installed plugins in the vault must be trusted. Local history, paths, scan metadata and recovery copies have no additional plugin encryption. Keep debug output private. Read the [security notes](SECURITY.md) before testing.

Large vaults can exceed the persistent cache. In one 10,000-file simulation, compression eliminated 4,548 repeat downloads after restart. Results vary by file names, metadata and WebView support. See the [scale results](docs/scale.md) before using metered networks.

## Development

Use Node.js 24. Run `npm ci` and `npm run check` for TypeScript checks, the browser bundle, automated tests and OAuth PoC regressions. The production entry point is `src/main.ts`. The separate PoC remains under `poc/oauth`.

Run `npm run lint` for Obsidian checks and `python3 test/package_smoke.py` for isolated packaging checks. See the [changelog](CHANGELOG.md) and [release and rollback checklist](docs/release.md).

Licensed under the [MIT License](LICENSE).
