# Sync modes and triggers

The sync command and the optional triggers use the same planner, scoped history and backup safeguards. Trigger settings control when a run is requested. Application mode controls how the resulting plan is handled.

## Application modes

New installations default to automatic non-conflict mode. Existing installations that have saved settings retain manual review until the user changes their mode.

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

Large changes always require explicit confirmation. Every mode rechecks the reviewed state before mutation, and verifies a local backup before any overwrite or deletion. Backups can be restored as separate files. The default retention is 30 days, configurable from 1 to 3650 days. The limit is 1 GiB per sync scope. If a verified backup cannot be saved, the destructive change stops. Housekeeping runs before applying a validated plan in every mode. Manual previews alone do not prune backups.

## Trigger options

All four optional triggers are disabled initially.

- **Startup** requests sync after the vault layout is ready.
- **Foreground** requests sync after Obsidian returns to a visible state.
- **File change delay** requests sync after the last eligible vault change. Set 1–3600 seconds, or 0 to disable. Changes to hidden paths and the vault's configuration directory are excluded. Events during an active operation are ignored to avoid self-triggered syncs.
- **Interval** requests sync periodically while the vault is open. Set 1–1440 minutes, or 0 to disable.

Triggers perform no work while Obsidian is closed. Mobile operating systems may suspend timers or network access while the app is in the background. A trigger while a run is active is ignored. A background trigger in manual review mode or with a large plan asks the user to open the manual sync command for review. Deferred conflicts can also be reviewed using that command. No background trigger opens a modal.

Device testing remains important for foreground transitions and file-change detection on Windows and Android.
