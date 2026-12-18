# ClearSync for pCloud

Transparent, recoverable sync between Obsidian and pCloud.

## Project status

ClearSync is in development. The installable plugin foundation provides a settings tab and a status command. Authentication and sync functionality are still planned, and the safeguards need to be validated before the plugin can be used with a production vault.

- Display name — ClearSync for pCloud
- Repository — `obsidian-pcloud-clearsync`
- Plugin ID — `pcloud-clearsync`
- Plugin foundation — [Set up the production Obsidian plugin and development workflow (#19)](https://github.com/s-titanium-74/obsidian-pcloud-clearsync/issues/19)
- OAuth feasibility — [Validate pCloud OAuth and callback behavior on Windows and Android (#1)](https://github.com/s-titanium-74/obsidian-pcloud-clearsync/issues/1)

## Build and install

For local development and testing on Windows and Android, follow the [manual build and installation guide](docs/manual-install.md). The production plugin is independent of the [OAuth proof of concept](poc/oauth/README.md).

## Goals

### See what will sync

Generate a sync plan that shows which files would be uploaded, downloaded, flagged as conflicts, or deleted, along with the reason for each decision. Record what changed and why.

### Recover previous versions

Back up files before overwriting or deleting them so that users can recover earlier versions. Pause when a sync would make a large number of changes or when the available information is insufficient to proceed safely.

### Use existing pCloud folders

Use the native pCloud API and let users select an existing folder at any depth as the sync root. Files can stay in their existing folder structure.

### Explain what the plugin can access

Document the authentication flow, required permissions, network destinations, token handling, and known limitations so users can assess the risks themselves.

## Initial release

These requirements describe planned features.

| Area | Plan |
| --- | --- |
| Platforms | Support Obsidian on both Windows and Android |
| Connection | Use the native pCloud API |
| Sync root | Allow selection of an existing folder at any depth |
| Files | Sync Markdown notes and attachments |
| Trigger | Start with manual sync and add automatic sync later |
| Direction | Use bidirectional sync as the initial design |
| Conflicts | Keep the version with the newer modification time. If the times cannot be compared or are equal, prefer pCloud by default and allow the user to prefer the device running the sync |
| File format | Keep standard Markdown and attachment formats |
| Distribution | Develop in a public repository and defer submission to Obsidian's official community plugin directory |

## Design details

### Authentication and secrets

ClearSync will use pCloud's `poll_token` flow. The plugin will ship with a public ClearSync app key so users can connect by approving access in their browser. The plugin will retrieve the token directly from pCloud. This design requires neither an operator relay nor a distributed app secret.

The proof of concept obtained a token and completed a read-only account check on both Windows and Android. The first Android attempt reported a transport error, and a later attempt succeeded. It keeps the token in memory. The planned plugin will use Obsidian Keychain (SecretStorage) for local persistence and stop with a clear message if secure storage is unavailable.

- Generate a fresh cryptographically random request ID for each attempt. Accept a result only for the active attempt in the initiating vault and discard late responses after cancellation or expiry.
- Open authorization at `my.pcloud.com` and restrict API calls to `api.pcloud.com` and `eapi.pcloud.com`.
- Keep request IDs, authorization URLs and tokens out of settings JSON, logs, diagnostics and synced files.
- Verify the grant's actual permissions and revocation process. The test app requested a dedicated app folder. An Android metadata check for a file in that folder succeeded. Access to existing folders elsewhere still needs verification.

[Issue #1](https://github.com/s-titanium-74/obsidian-pcloud-clearsync/issues/1) tracks the acceptance criteria. The [OAuth proof of concept](poc/oauth/README.md) documents the findings and the remaining device tests.

### Sync roots and paths

- Allow folder selection at any depth and consider storing the root by folder ID.
- Check the contents when a sync root is selected or changed, and keep the previous root's sync history tied to that root.
- Stop if the sync root is missing or inaccessible, or if listing its contents fails. Only a successful listing can establish that a folder is empty.
- Validate remote paths to prevent writes outside the vault through paths such as `../`.

### Change detection and conflicts

- Record the state of both sides after successful syncs to distinguish changes on one side, changes on both sides, and possible deletions.
- Evaluate file sizes and content hashes as additional change signals, including their availability and cost.
- If both sides changed, keep the version with the newer modification time. When the times are equal, unavailable, or invalid, use the configured preference. The default is pCloud. The other option is the device running the sync.
- Back up the version that loses an automatic conflict before overwriting it. Skip the overwrite if the backup fails.
- In the initial release, sync renames and moves as a deletion at the old path and a creation at the new path.

### Sync planning and execution

- Separate plan generation from execution and consider offering a read-only dry run.
- Start the first sync with the same Sync button. Copy files that exist on only one side to the other side. Apply the conflict rules when files at the same path have different contents.
- Define when large changes should pause a sync and how users can confirm them.
- Recheck the target immediately before overwriting or deleting it. Replan or stop if it changed after the plan was created.
- Make it safe to retry after a connection interruption, an API error, or app closure.
- Verify upload and local replacement behavior so incomplete transfers cannot appear as finished files.
- Decide how to handle simultaneous syncs on multiple devices as well as overlapping runs on the same device.

### Deletion and backups

- If a file existed on both sides at the previous sync, propagate a deletion automatically when the file on the other side is unchanged. The rule for a deletion on one side and an edit on the other remains open.
- Back up a file before overwriting or deleting it. If the backup fails, keep the original file in place.
- Evaluate local backups, pCloud backups, trash, and revision history before choosing where to keep previous versions.
- Let users open a backed-up version from sync history and restore it as a separate file.
- Keep backups for 30 days from the date they were created by default, with a configurable retention period. Remove expired backups during the next manual sync.
- Exclude backups from normal sync and consider a storage limit.

### Logging and release quality

- Record what happened to each file and why. Keep note contents, tokens, and complete authentication URLs out of logs.
- Consider redacting paths in diagnostics and letting users review the output.
- Omit telemetry by default.
- Document the build and set up CI so users can trace release artifacts back to the public source.
- Cover authentication, path validation, conflicts, deletion safeguards, and recovery after interruptions with automated tests.

## Outside the initial release

- Support for other cloud providers
- Automatic or continuous background sync
- Automatic merging of Markdown content
- Sync for Obsidian and plugin settings, provisionally

Automatic sync should use the same change detection and backup logic as manual sync. Its triggers and behavior while Obsidian is closed remain open.

## Next steps

1. Verify direct polling with a separate pCloud account using the same app key and check Android reliability when switching apps.
2. Check request ID expiry, reuse and exposure through browser URLs, and verify Android Keychain encryption at rest before release.
3. Verify selection of an existing folder by ID and read-only file listing.
4. Write tests for sync planning, backups, and conflict handling, then implement manual sync in stages.

Use a test account and vault for verification. Keep secrets out of issues, logs, and Git.
