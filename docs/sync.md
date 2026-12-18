# Manual sync behavior

The preview reads both trees and the last reconciled state scoped to the account, region and selected pCloud folder. It lists proposed uploads, downloads, deletions and skips with their reasons. Markdown notes and attachments are treated as binary content. Hidden path segments, including the default Obsidian configuration directory and staging files, and the vault's configured settings directory are excluded. Non-portable paths, case or Unicode aliases and file/folder collisions stop the plan. Scan failures are errors.

Each entry uses a SHA-256 content hash, a byte count and an optional modification timestamp in milliseconds. Hashes distinguish equal content independently of clock differences. Local scans read complete files and remote scans download complete files, so the preview requires bandwidth and time proportional to the remote file contents. Files are held in memory individually during hashing and transfers. pCloud exposes modification times at second-level precision, so timestamps within the same second are treated as equal for conflict resolution.

- On first sync, files present on one side are copied to the other. Differences at a shared path are resolved by modification time.
- After sync, an edit on one side is propagated when the other side still matches the recorded content.
- Simultaneous edits use the newer valid timestamp, with pCloud preferred by default for equal or unknown timestamps. The device preference can override this tie-breaker.
- If one side has deleted a file and the surviving file is unchanged, the deletion is propagated. If one side has deleted the file and the survivor is edited, the edit wins and the file is recreated on the side where it was deleted.
- Renames and moves are handled as deletion at the old path and creation at the new path. Empty directory creation and removal are outside the current file-sync behavior.

A plan requires explicit confirmation for at least 20 file mutations, at least five deletions, or at least two deletions accounting for 25% or more of the existing sync state. A fresh scan checks the preview before execution. Before each mutation, the source and target are rechecked by content; every overwrite or deletion requires a verified local recovery backup. Transfers are staged, verified by hash and renamed into place. A platform that refuses replacement via rename causes the operation to fail; the backup and existing file remain available. Failed transfers may leave hidden staging artifacts if the device or connection closes unexpectedly.

The baseline is checkpointed after each reconciled file. On error or cancellation, execution stops. A fresh preview on retry recognizes completed changes even if the device stopped after a mutation but before its corresponding checkpoint. Failed or ambiguous scans cause the sync to stop. Only one run per scope is allowed in the same plugin process. Multiple devices have independent baselines; neither the local filesystem API nor pCloud provides a cross-device compare-and-swap transaction. Another device or editor can still change a file between the last check and mutation. Use a test vault and avoid simultaneous syncs while evaluating this implementation.

Desktop scans reject filesystem symbolic links. Android vaults must use ordinary files and directories accessible to Obsidian's adapter.
