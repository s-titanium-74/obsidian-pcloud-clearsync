# ClearSync for pCloud

Sync Obsidian notes and attachments between your vault and a dedicated pCloud folder. Review every change or let independent changes sync while you decide how to handle conflicts. Compare text changes, choose which version to keep and restore earlier versions from local backups.

> **Available in the Obsidian Community plugins directory.** Version 0.1.2 is a beta. Use a disposable vault and keep independent backups. Basic sync has been tested on Windows and Android. Sync is disabled on iOS. See [device results and outstanding checks](docs/verification.md#production-client-smoke-tests) before testing.

**Requirements** · Obsidian 1.11.5 or later and a pCloud account. The interface is in English.

Version [0.1.2](CHANGELOG.md) speeds up previews and transfers and checks uploads against pCloud checksums.

On Android, ClearSync keeps syncing other files when a file or folder name exceeds 255 UTF-8 bytes. Check **History and recovery** for the affected path, shorten the name at the source and sync again.

## Personal use across devices

ClearSync is designed for one person syncing one device at a time. **Wait for sync to finish before editing the same file or starting a sync on another device.** Keep other sync tools off for this vault.

If another device or app saves a file after ClearSync’s final check but before a replacement or deletion, that edit can be lost without a conflict prompt. The recovery copy contains only the earlier version. This can also happen when another app saves a local file while ClearSync is deleting it. See [known limitation #62](https://github.com/s-titanium-74/obsidian-pcloud-clearsync/issues/62).

## Install

ClearSync is available from [Obsidian Community plugins](https://community.obsidian.md/plugins/pcloud-clearsync).

1. Open **Settings → Community plugins** and turn on community plugins if needed.
2. Select **Browse** and search for **ClearSync for pCloud**.
3. Open the plugin entry, select **Install**, then **Enable**.

To update, use **Check for updates** in Community plugins. If you prefer manual installation, download the ZIP from [GitHub Releases](https://github.com/s-titanium-74/obsidian-pcloud-clearsync/releases) and follow the [installation guide](docs/manual-install.md#install-from-a-zip).

## Try your first sync

Open **Settings → ClearSync for pCloud** and follow **Set up ClearSync**.

1. **Connect** to pCloud. Confirm that the consent screen limits access to the dedicated app folder, approve in your browser and return to Obsidian.
2. **Choose folder** opens automatically after sign-in if the account has no sync folder. Check the suggested path under `/Applications/<app folder>`. You can use a matching folder, create one named after the vault or choose a different location. Closing the picker leaves setup on this step.
3. **Preview first sync** shows the proposed changes before any changes are applied, even in an automatic mode. Review uploads, downloads and deletions. Use **Compare text** for small Markdown or text files. Choose **Apply plan** to accept the changes or **Finish setup** if all files already match. Empty vaults with empty destinations finish setup automatically after this preview.

If you leave setup, resume from settings, the desktop status bar or the mobile ribbon. After setup, the default **Automatic non-conflicts** mode can apply independent changes, including deletions, whenever sync runs. Choose **Manual review** to keep reviewing every change.

![ClearSync review showing conflicting edits to a sample note on the device and pCloud](docs/review.png)

*Example rendered with synthetic notes. Appearance varies by theme.*

## Choose how to sync

| Application mode | What happens when sync runs |
| --- | --- |
| Manual review | You approve the plan before files change. |
| Automatic non-conflicts | Independent changes sync first. Conflicts wait for review. |
| Automatic conflict policy | Choose a preferred device or pCloud copy, the newest version or the oldest. Unresolved conflicts wait for review. |

Policies select a whole file. Large changes always require confirmation. Closing a review leaves completed changes in place.

**When sync runs** is a separate setting. Startup, foreground, file change and interval triggers start off. Click a review notice or the desktop status bar to open a fresh review. On mobile, check the ribbon or run **Show status**. Remote edits appear on the next scan. See [modes, triggers and debug notices](docs/modes.md).

### What happens to your files

- The entire eligible vault syncs with one folder. Hidden paths and the vault configuration directory are excluded. Avoid symbolic links. Switching folders changes which sync history applies.
- On first sync, files found on only one side copy to the other. Different contents at the same path create a conflict. Later, deleting a file removes its unchanged counterpart. If the other copy was edited, automatic conflict resolution restores the edit. See [sync rules](docs/sync.md).
- ClearSync defers changes to notes with unsaved edits. Before overwriting or deleting a file, it saves a verified copy on the device running sync. **History and recovery** can [restore a separate copy](docs/recovery.md). Backups default to 30 days with a 1 GiB limit per sync location. Keep independent backups.
- ClearSync [compares uploads with the checksum pCloud reports](docs/cloud.md) before replacing a file. If pCloud returns no checksum, the next scan reads the uploaded bytes. A same-size transfer error can then go unnoticed during upload and appear as a remote edit later.

## Performance and mobile data

A scan with a complete cache and no changes can use one request. That request still downloads the folder listing, which grows with the vault. The first scan also reads uncached remote files in full.

| Files | First reconciliation (requests) | Unchanged preview after restart (requests) | Listing size before compression |
| ---: | ---: | ---: | ---: |
| 100 | 203 | 1 | 16 KB |
| 1,000 | 2,003 | 1 | 162 KB |
| 10,000 | 20,003 | 1 | 1.64 MB |

In a simulation with identical files on both sides, seven later changes took 58 requests at each size. The next preview took one request because pCloud's checksums had already verified the three uploads. Listing sizes are simulated response bodies. Actual mobile data use varies with compression, file names and network overhead. See [scale results and data volumes](docs/scale.md) and the [before-and-after comparison](docs/sync-io.md).

On a metered connection, start with manual checks and leave frequent interval checks off. Large vaults can exceed the [saved cache](docs/performance.md). **ClearSync for pCloud: Clear scan cache** forces fresh reads on the next scan.

## Privacy and limits

Authorization opens at `my.pcloud.com`. The plugin sends files and metadata over HTTPS to the regional API at `api.pcloud.com` or `eapi.pcloud.com` and downloads files from pCloud content servers. ClearSync sends no telemetry.

Obsidian SecretStorage holds the access token. Trust the other plugins installed in your vault. History, paths, scan metadata and recovery copies have no additional plugin encryption. Keep debug output private. **Disconnect** clears local credentials. Revoke access separately in pCloud. See [security notes](SECURITY.md) and [network destinations](docs/cloud.md).

## Development

Use Node.js 24. Run `npm ci`, `npm run check` and `npm run lint` for the build, type checks, tests and linting. Run `python3 test/package_smoke.py` for isolated packaging checks. See the [build instructions](docs/manual-install.md#build-from-source), [OAuth proof of concept](poc/oauth/README.md), [changelog](CHANGELOG.md) and [release checklist](docs/release.md).

Licensed under the [MIT License](LICENSE).
