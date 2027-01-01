# Changelog

## 0.1.2 Beta

- Check each upload against the checksum pCloud returns and stop before replacing the existing file if it differs. The next preview no longer downloads verified uploads again. See [upload checks](docs/cloud.md).
- Scan the vault and pCloud at the same time.
- Save the scan cache once per automatic sync. If the app closes during a sync, up to 16 recently downloaded files may be downloaded again.
- Reuse the contents of the file being applied. Files that exceed the shared download buffer are downloaded once in preview and once during apply, instead of up to four times.
- Apply up to three files in parallel. Local replacements, backups and sync state are still written one at a time, and selected conflicts still wait for independent changes.
- Download up to six files in parallel during preview. Reduce this after throttling or server errors and retry the affected files.
- Scan up to 16 local files at once on desktop, with a limit on the total size held in memory.
- Measure recovery storage once per sync instead of before every backup.

## 0.1.1 Beta

- Android now defers pCloud paths with a file or folder name longer than 255 UTF-8 bytes. Other downloads can proceed. Review and **History and recovery** show the reason. Shorten the name at the source and sync again to finish setup.
- The optional debug log includes the sanitized failure reason from **Last result** and identifies failures after review.

## 0.1.0 Beta

Initial GitHub prerelease. Basic sync has passed on Windows and Android. See [device coverage](docs/verification.md#production-client-smoke-tests) for outstanding checks.

Use a disposable vault and sync one device at a time. Concurrent edits can be lost after the final check. After the first review, new installations automatically apply independent changes, including deletions, when sync runs. Select **Manual review** to keep reviewing all changes. See [installation and updates](docs/manual-install.md) and [rollback](docs/release.md#rollback).

- Follow a three-step setup guide to connect, confirm a suggested or custom folder and review the first sync.
- Browse pCloud folders by name and confirm the destination path. Keep the settings scroll position when changing preferences.
- Reuse recently downloaded content during sync. Uploads checked by metadata are read back on the next scan. A same-size transfer error may go undetected until then.

- Connect a vault to a selected pCloud folder and preview changes on both sides.
- Review individual files, compare text, defer conflicts or configure automatic policies.
- Start checks on startup, foreground, file changes or a timer. Inspect pending work and optional local diagnostics.
- Load native filesystem checks and listen for window focus only in the desktop app, independent of the selected layout.
- Reuse verified hashes across restarts and fetch the remote tree recursively.
- Compress large scan caches within the existing storage limit and write smaller incremental checkpoints. Review [checkpoint compatibility](docs/recovery.md#checkpoint-compatibility) before upgrading.
- Move existing local files aside with the Obsidian adapter and recover interrupted replacements before scanning.
- Back up replaced and deleted versions locally and restore separate copies.
- Require extra confirmation for large changes, validate saved state and stop on failed recovery writes.
- Accept provider-issued HTTPS download hosts under the pCloud domain with strict hostname validation.
- Package the plugin script, manifest and stylesheet together. iOS initialization is disabled.
