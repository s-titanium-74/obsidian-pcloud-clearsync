# Recovery storage and failure behavior

ClearSync keeps verified backups of both the device and pCloud versions that are about to be replaced or deleted. The backup is stored locally on the initiating device under its Obsidian configuration directory, in `pcloud-clearsync-archive`. Separate subdirectories identify each account, region and sync root by a hash. The vault configuration is excluded from normal sync.

A local copy makes recovery independent of the pCloud API and usable without a connection. pCloud copies in a separate folder would consume cloud space and require additional successful API calls. pCloud trash and revision history can be useful supplementary recovery sources, but their availability and retention can vary with account and operation; ClearSync does not depend on them. Local trash alone cannot protect overwritten or remotely deleted files.

Backups use original bytes and SHA-256 verification. The plugin writes and verifies the staged copy and metadata before publishing the backup identifier. A failed backup stops the sync before the corresponding overwrite or deletion. A confirmed backup is retained if sync is interrupted later. History can discover backups even if a later operation record was interrupted. Sync state is committed as a verified generation; interrupted staging files are ignored.

The default retention is 30 days. Applying a validated plan in any mode removes backups strictly older than the configured age, including abandoned backup staging directories. The archive permits up to 1 GiB of backup payload per sync root. If the next backup would exceed that cap, changes stop to preserve existing unexpired backups and the source file. A read-only preview does not run housekeeping. History remains available after backup expiration.

Open **Sync history**. **View saved text** displays the verified contents of Markdown and plain text backups up to 1 MiB. Select **Restore and open separate copy** for any backup. ClearSync verifies the archived bytes and writes a uniquely named recovered file in the vault root, then opens it when Obsidian recognizes the file. A recovered file is a normal vault file and may be picked up by future syncs. The original path appears in history.

Backups are ordinary, unencrypted local files. Loss of the device, the vault configuration directory, or storage corruption can also remove their recovery value. Keep independent vault backups. Device shutdown durability depends on the Obsidian filesystem adapter and the underlying filesystem; staged writes are verified through that adapter, which does not expose a disk flush operation.

## Checkpoint compatibility

A sync run starts by writing a full checkpoint on the first baseline change. At 256 files or more it can then write a cumulative record of up to 128 changed paths, including deletions. Each record references one retained full checkpoint. Both are required to reconstruct the latest state. ClearSync verifies the base and the changes before using them. Missing referenced data or failed verification stops the sync.

The current build reads older full checkpoints. Older builds cannot read a format 2 change record. Before upgrading, save independent copies of both trees and the entire configuration directory. If you need to revert, follow the [rollback procedure](release.md#rollback) with a compatible snapshot. Never delete just the newest record.
