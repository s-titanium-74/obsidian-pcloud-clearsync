# ClearSync for pCloud

ClearSync is an experimental bidirectional sync plugin for Obsidian. It previews changes between a vault and an existing pCloud folder, records decisions and makes local recovery copies before replacement or deletion.

**Use only disposable test vaults and test accounts.** Windows and Android device validation, provider polling guarantees and production permissions are pending. No public release is available. The minimum target is Obsidian 1.11.5. Community-directory submission is outside this preview.

## Try the preview

1. Follow the [installation guide](docs/manual-install.md) to install a configured build. A source build without a public app key cannot connect.
2. Open **Settings → ClearSync for pCloud → Connect**. Review the browser consent screen, approve access and return to Obsidian.
3. Select **Choose** and open an existing disposable folder. Check the path and ID before selecting **Use this folder**. The whole eligible vault participates. Switching folders keeps the previous folder's history separate.
4. Select an [application mode](docs/modes.md) before running **ClearSync for pCloud: Sync**. New setups apply non-conflicting changes immediately, including deletions. Existing settings retain manual review. Choose **Manual review** to preview everything before applying. Optional automatic triggers start disabled. Closing a review leaves completed changes in place.
5. Check the desktop status bar, mobile ribbon or **Show status** command for [pending changes](docs/modes.md#status-and-settings). Click a review notice or the desktop status bar to inspect a fresh plan before applying anything. Remote changes are detected on the next scan. For timing diagnostics, enable [Debug mode](docs/modes.md#debug-mode) under **Advanced**.
6. Check **History and recovery**. View small text backups or restore a separate copy. Disconnect clears local credentials. Revoke access separately in pCloud.

## What sync does

- A first sync copies files unique to either side. Subsequent runs use content hashes and the last successful state. A deletion propagates when the survivor is unchanged. An edit takes precedence over a simultaneous deletion when resolving automatically.
- Review conflicts individually or in bulk. Choose the device or pCloud version, compare small text files or defer. Automatic policies can prefer a side or use the newer or older modification time. Time-based policies defer ties and unknown times.
- Hidden paths and the vault configuration directory are excluded. All other eligible files, including attachments, participate. Use a dedicated vault. Avoid symbolic links and concurrent syncs on multiple devices.
- Each preview requests the selected pCloud folder tree in one call, with a per-folder fallback. Scans can [reuse verified hashes](docs/performance.md) for unchanged files across restarts. Paths and metadata are saved locally. Use **ClearSync for pCloud: Clear scan cache** to force fresh reads on the next sync. Start with a small test tree. Failed listings and unsafe paths stop the run.
- Large changes require extra confirmation. Backups are unencrypted local files, retained for 30 days by default with a 1 GiB limit per scope. ClearSync sends no telemetry.

See [sync rules and limits](docs/sync.md), [backup storage](docs/recovery.md), [connection and network destinations](docs/cloud.md), [device tests and troubleshooting](docs/verification.md), and [the OAuth PoC](poc/oauth/README.md).

## Development

Use Node.js 24. Run `npm ci` and `npm run check` for TypeScript checks, the browser bundle, automated tests and OAuth PoC regressions. The production entry point is `src/main.ts`. The separate PoC remains under `poc/oauth`.
