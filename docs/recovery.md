# Recovery storage and failure behavior

ClearSync keeps verified backups of both the device and pCloud versions that are about to be replaced or deleted. The backup is stored locally on the initiating device under its Obsidian configuration directory, in `pcloud-clearsync-archive`. Separate subdirectories identify each account, region and sync root by a hash. The vault configuration is excluded from normal sync.

A local copy makes recovery independent of the pCloud API and usable without a connection. pCloud copies in a separate folder would consume cloud space and require additional successful API calls. pCloud trash and revision history can be useful supplementary recovery sources, but their availability and retention can vary with account and operation; ClearSync does not depend on them. Local trash alone cannot protect overwritten or remotely deleted files.

Backups use original bytes and SHA-256 verification. The plugin writes and verifies the staged copy and metadata before publishing the backup identifier. A failed backup stops the sync before the corresponding overwrite or deletion. A confirmed backup is retained if sync is interrupted later. History can discover backups even if a later operation record was interrupted. Sync state is committed as a verified generation; interrupted staging files are ignored.

The default retention is 30 days. Applying a validated plan in any mode removes backups strictly older than the configured age, including abandoned backup staging directories. The archive permits up to 1 GiB of backup payload per sync root. ClearSync measures stored backups once per apply, after expiring old ones, and adds each new backup to that total. A failed backup triggers a new measurement. If the next backup would exceed that cap, changes stop to preserve existing unexpired backups and the source file. A read-only preview does not run housekeeping. History remains available after backup expiration.

Open **Sync history**. **View saved text** displays the verified contents of Markdown and plain text backups up to 1 MiB. Select **Restore and open separate copy** for any backup. ClearSync verifies the archived bytes and writes a uniquely named recovered file in the vault root, then opens it when Obsidian recognizes the file. A recovered file is a normal vault file and may be picked up by future syncs. The original path appears in history.

Backups are ordinary, unencrypted local files. Loss of the device, the vault configuration directory, or storage corruption can also remove their recovery value. Keep independent vault backups. Device shutdown durability depends on the Obsidian filesystem adapter and the underlying filesystem; staged writes are verified through that adapter, which does not expose a disk flush operation.

## Checkpoint compatibility

The first baseline is stored as a full checkpoint. At 256 files or more, single-path commits can reuse a verified full checkpoint from an earlier run, including after a restart. Each cumulative record covers up to 128 changed paths, including deletions. The next commit beyond that limit writes a new full checkpoint. A group of newly matching paths can also establish a new full checkpoint. Each record references one retained full checkpoint. Both are required to reconstruct the latest state. ClearSync verifies the base and the changes before using them. Missing referenced data or failed verification stops the sync.

The current build reads older full checkpoints. Older builds cannot read a format 2 change record. Before upgrading, save independent copies of both trees and the entire configuration directory. If you need to revert, follow the [rollback procedure](release.md#rollback) with a compatible snapshot. Never delete just the newest record.

## Interrupted local replacements

For a download that replaces a local file, ClearSync first saves a verified archive backup. The desktop and Android implementations then use the same Obsidian adapter operations.

1. Write the download beside the destination as `.clearsync-stage-<id>`. Check its size and SHA-256 digest.
2. For Markdown, prepare and verify an original copy as `.clearsync-old-<id>.pending` before publishing the record. A forced stop can leave a hidden pending copy. Save and verify `pcloud-clearsync-replacement.json` under the vault configuration directory. This vault-wide record includes the relative path, operation ID and expected versions. It contains no account credentials or file bodies.
3. For existing Markdown, rename the verified pending copy to `.clearsync-old-<id>` and update the indexed note in place using `Vault.process()`. The format 2 record identifies this operation. For other existing files, recheck the current file and move it to `.clearsync-old-<id>`. Verify the moved original and the staged bytes. Check that the destination remains vacant and rename the stage into place.
4. Verify the installed bytes before removing the temporary original. Clear the record last. Retention and storage limits for the separate history backup still apply.

The format 1 rename sequence leaves a short gap. ClearSync still recovers earlier Markdown operations that used this sequence. Pause external editors and other synchronization tools. An external writer can still race a final check. The adapter provides no guarantee that all writes survive a power failure.

ClearSync checks for unfinished work at plugin load, even offline, and before both preview and apply. Recovery can change local files before a read-only preview. It does not send changes to pCloud. Cancellation after the original moves can finish recovery before returning.

| Verified state | Recovery |
| --- | --- |
| Original still in place with verified temporary copies (format 2) | Remove matching temporary copies and clear the record. |
| Original still in place, no temporary original | Discard the matching stage if present and clear the record. |
| Destination missing, temporary original intact | Restore the original name and verify the bytes before cleaning up. |
| New version installed, stage absent or verified (format 2) | Verify and finish cleanup. The next preview checks both sides again. |
| Unexpected or partial content, damaged record or ambiguous state | Stop and preserve the available versions for manual review. |

If recovery is blocked, stop syncing on all devices. Copy the entire vault including hidden files and configuration to independent storage. Preserve the remote tree too. Resolve temporary storage or permission issues and retry Sync in **Manual review**. If a file has changed, compare the copies outside the vault with the saved history and the remote version. Keep every distinct version. Do not guess which hidden files to delete or install an older build while a replacement is pending. When the record is missing and a temporary original remains, preserve it and get help before resuming sync.
