# Sync modes and triggers

The sync command and the optional triggers use the same planner, scoped history and backup safeguards. Trigger settings control when a run is requested. Application mode controls how the resulting plan is handled.

## Status and settings

The settings tab groups connection, sync, automatic timing, backup usage and recovery, safety and advanced information. The collapsed diagnostics summary omits credentials, account identifiers, paths and note contents. The plugin interface is in English.

During **Set up ClearSync**, the desktop status bar and mobile ribbon take you to the next step. **Connect to pCloud** starts authorization. **Choose a sync folder** opens the picker. **Ready for first sync** opens the first review.

After setup, click the desktop status bar item to open a fresh review. You can also focus it and press Enter or Space. The review requires **Apply plan** even in automatic modes. The **Sync** command and **Sync now** button still use the configured application mode. On Android, the ribbon icon shows status. The **Show status** command reports the connection, selected folder and last run. The settings tab shows local backup usage for the current folder, including staging payloads counted against the 1 GiB limit.

- **Sync status unknown** means this scope has no recorded check. Run a sync to check both sides.
- **Pending** can indicate an observed local change, a deferred decision, a failure or an interrupted run. Inspect the last result and start a new preview in manual review mode.
- **Up to date** means the last scan or completed run found no remaining differences and ClearSync has seen no subsequent eligible changes. Remote edits, changes while Obsidian was closed and missed events require another scan to detect.

ClearSync records a change counter and per-scope state in vault-local storage on this device. The marker contains no note contents, filenames or tokens. Switching sync folders keeps their status separate. Restore operations can create new work. Late file notifications may conservatively mark a completed transfer as pending. If local storage is unavailable the marker may not survive a restart. The indicator never replaces a full scan.

## Review alerts

Scheduled runs leave one persistent notice when a review is needed. The notice distinguishes ordinary pending changes, unresolved conflicts (warning) and failed syncs (error). Arrows show proposed uploads and downloads from the latest scan. Deletions and conflicts are counted separately. Automatic non-conflict runs can finish the independent changes before reporting what remains. Successful scheduled runs without pending changes clear the alert.

Click the notice or **Review changes** to scan both sides again. The alert clears when review opens. Closing the review without applying leaves the files pending. **Dismiss** hides the notice without accepting changes. Repeated identical notices stay dismissed until the alert changes or clears. The status bar remains available. The alert itself lasts only for the current plugin session. Switching accounts or folders clears it.

## Comparing text and finishing a sync

For eligible Markdown and text files present on both sides (up to 64 KiB each), choose **Compare text**. The bordered pane uses smaller monospace text and wraps long lines. The two number columns show local and pCloud line numbers in that order. A minus sign marks a line found only on this device. A plus sign marks a line found only on pCloud. Unmarked lines match. The legend stays visible as you scroll. These markers describe the versions. Use **Decision** to choose what to apply.

If either version exceeds 400 lines, the pane shows both complete versions in separate sections. **Hide comparison** collapses the pane.

After a successful foreground sync with no deferred changes, the dialog closes after 1.2 seconds. **Close** still works immediately. Errors, deferred changes and plans awaiting a decision stay open. An automatic check triggered in the background never opens a dialog.

## Debug mode

Enable **Settings → ClearSync for pCloud → Advanced → Debug mode** during testing. It starts off on new and upgraded installations. Enabling it leaves sync timing, permissions and application mode unchanged. Three independent switches are available.

- **Trigger and timing notices** shows brief messages for automatic triggers, delays, skipped checks, outcomes and elapsed time. A new debug message replaces the previous one. These messages are separate from persistent review alerts.
- **Countdown** shows the remaining wait for a queued check on the desktop status bar, including delays caused by the minimum interval. For example, a file edit 15 seconds after an automatic start with a 10-second file delay and 60-second minimum waits approximately 45 seconds. The countdown starts once an event is queued. It does not count down to a future periodic trigger.
- **Debug log** keeps the latest 100 events in memory with UTC timestamps. Open **View debug log** or use **Copy debug log**. A cache hit count of 2/2 means both eligible file versions on that side were reused. Plan counts describe proposed changes. Check the outcome to confirm completion. Failed syncs include the same sanitized reason shown in **Last result**. **After review** marks failures following plan confirmation, including the recheck before any writes. Timing ends when the initial result or review is ready, excluding time spent making review decisions.

The log omits filenames, paths, account identifiers, credentials, note content and raw exceptions. Copying writes the displayed log to the system clipboard. Disabling the log or debug mode, or unloading the plugin, clears the in-memory history. No debug history is saved to disk.

## Application modes

The first sync for each account and destination requires review. Automatic triggers cannot apply a plan or finish setup. Open **Preview first sync** and use **Apply plan** to establish the baseline. If all files already match, choose **Finish setup** to save the baseline. If both sides are empty, opening the first preview is enough. If you cancel or defer changes, return to setup to finish the review.

After setup, new installations default to **Automatic non-conflicts**.

| Mode | Behavior |
| --- | --- |
| Manual review | Review all proposed changes. Choose the device version, pCloud version or defer for eligible paths. |
| Automatic non-conflicts | Apply independent changes automatically and leave conflicts for review. |
| Automatic conflict policy | Apply independent changes and resolve conflicts using the selected policy. Unresolved conflicts remain for review. |

Choose a policy for automatic conflict resolution. Each policy selects a whole file. ClearSync does not merge lines. To retain both versions permanently, restore the backup as a separate file before it expires.

- Ask leaves conflicts for review.
- Prefer this device uses the local file.
- Prefer pCloud uses the remote file.
- Newest chooses the file with the newer modification time.
- Oldest chooses the file with the older modification time.

Newest and oldest defer a conflict when either timestamp is unavailable or both fall in the same second. An edit concurrent with a deletion recommends preserving the edited file in review modes. Automatic conflict-policy mode preserves that edit and recreates the deleted file. Deferred paths keep their previous baseline so a later run can identify the remaining conflict.

Large changes always require explicit confirmation. Safety settings default to 20 changes or 5 deletions. The additional guard for at least two deletions affecting at least 25% of the baseline always applies. Every mode rechecks the reviewed state before mutation, and verifies a local backup before any overwrite or deletion. Backups can be restored as separate files. The default retention is 30 days, configurable from 1 to 3650 days. The limit is 1 GiB per sync scope. If a verified backup cannot be saved, the destructive change stops. Housekeeping runs before applying a validated plan in every mode. Manual previews alone do not prune backups.

## Trigger options

All four optional triggers are disabled initially.

- **Startup** requests sync after the vault layout is ready.
- **Foreground** requests sync after Obsidian returns to a visible state. On desktop, returning focus also requests a check.
- **File change delay** requests sync after the last eligible vault change. Enable the toggle to choose 1–3600 seconds. Changes to hidden paths and the vault's configuration directory are excluded. Events during an active operation are ignored to avoid self-triggered syncs.
- **Interval** requests sync periodically while the vault is open. Enable the toggle to choose 1–1440 minutes.

The minimum automatic interval defaults to 60 seconds between automatic starts. Events during this interval share a delayed request. Set the minimum to zero to remove the delay. The Sync command is always independent of this limit.

Triggers perform no work while Obsidian is closed. Mobile operating systems may suspend timers or network access while the app is in the background. A trigger while a run is active is ignored. A scheduled check in manual review mode that detects changes, a large plan or unresolved conflicts prompts the user to open a review. No background trigger opens a modal.

Device testing remains important for foreground transitions and file-change detection on Windows and Android.
