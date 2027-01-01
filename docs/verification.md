# Preview verification and release gates

**0.1.2 Beta.** The merged changes passed a synthetic test on Windows with a real US app-folder connection, covering uploads up to 12 MiB, downloads, deletions in both directions, a plugin reload and an upload corrupted in transit. See the [results](https://github.com/s-titanium-74/obsidian-pcloud-clearsync/pull/109#issuecomment-8278321707). That test used the production client ID in a local build. The packaged release, the EU region and Android have not been tested with this version. On Android, watch memory use during the first sync of a large vault, because more files are transferred at once.

**0.1.1 Beta.** Windows and Android remain supported. Automated tests cover Android name limits and deferred downloads. Physical device checks for this build are pending on both platforms. On Android, review a batch containing a 261-byte filename, check that other files sync, then shorten the name and confirm the remaining download.

**0.1.0 Beta device evidence.** The latest device tests used the production public client ID with a dedicated app folder. The app's consent screen and actual access define its permissions. Never use live notes, your primary account or personal attachments for these tests.

## Evidence and outstanding checks

The [original PoC](../poc/oauth/README.md) verified direct polling and read-only account access on Windows and Android. One initial Android transport attempt failed. A dedicated app-folder metadata check passed on Android. A synthetic Keychain entry persisted across restart and was absent from a second vault on both devices. These results do not validate the new plugin.

Automated tests cover synthetic regional polling, late cancellation, folder selection, planning, stale plans, backup failures, corrupt data, thresholds, interruptions and recovery. The integration test uses a temporary filesystem and simulated pCloud responses. No device result is inferred from it.

## Production client smoke tests

The maintainer reported successful file sync on Windows and Android using the production client configured for **Specific folder** access. The tests used disposable vaults. Results below cover the observed workflows only.

| Platform | Build | Evidence |
| --- | --- | --- |
| Windows | `2f023f56` | US connection, subfolder selection and one applied change. The updated `4f26585e` files were installed later. Reload of that build was not independently confirmed. |
| Android | `4f26585e` | File sync, sign-in retained after restart, edits reaching Windows, conflict resolution, restoration of a deleted file from backup and automatic sync passed according to the tester. |

The Android ZIP was read back after transfer and its three installed files matched the package. ZIP SHA-256 is `d7c8f873d7a8ec28948251793754b3e2357f8b9963082a0748566bd1d23f9643`. Android OS, Obsidian and browser versions, account region and individual trigger types were not recorded.

The maintainer subsequently confirmed sync with a newly created EU account and reported that the Android setup check passed. The Windows candidate containing the three-step setup guide was installed at `01536c68`. The exact consent text and Android build checksum for these later checks were not recorded.

During revocation testing, sync reported a `listfolder` failure after access was removed. After reauthorization, a download failed with `Unsupported pCloud content host`. The maintainer confirmed successful sync on Windows after installing the fix at `e3c9a1c6`. The maintainer also confirmed successful resync after a network interruption. See [#80](https://github.com/s-titanium-74/obsidian-pcloud-clearsync/issues/80) and [#48](https://github.com/s-titanium-74/obsidian-pcloud-clearsync/issues/48).

### Additional device coverage

The maintainer accepts the reported smoke tests for the personal-use beta. The following cases have not been separately recorded. External pCloud and Obsidian implementation details are outside the beta acceptance criteria.

| Area | Still to verify |
| --- | --- |
| Production authorization | Denial, cancellation, expiry and revocation on Android. |
| Device storage | Vault isolation with the current plugin. |
| Regional and device coverage | Nested folder selection and regional coverage on both platforms with the same candidate. |
| Resilience | Stale plans, large changes, local replacement recovery and individual trigger timing on the current candidate. Record the results in [#48](https://github.com/s-titanium-74/obsidian-pcloud-clearsync/issues/48). |

## First setup checks

1. In a fresh disposable vault, confirm **Connect** is the first action. Sign in and close the folder picker. Reopen settings and verify the next action is **Choose folder**.
2. Check the suggestion against the vault name. Verify that closing the picker creates nothing. Explicitly create the suggested folder. On a second device with the same vault name, verify that the existing folder is offered.
3. Choose a different destination through the full picker. Enable an automatic trigger with an automatic policy and a disposable pending file. Confirm no files change until the first plan is reviewed and applied. Cancel once and restart before completing the review.
4. Confirm the guide disappears after completion, then switch to a previously unused destination. Verify that the first review is required again.

## Windows preview run

Obsidian 1.15.1 on Windows, US region, test app with a dedicated folder. Direct polling, account verification and retrieval from SecretStorage after plugin reload succeeded. The initial picker incorrectly expected folder ID 0 in the response. Resolving the returned folder ID at discovery time allowed selection and persistence. The WebView returned pCloud result 7010 for a download-link request. The same read-only request and content download succeeded with Obsidian native networking. The preview showed one upload and one download, with no deletions or conflicts. The approved plan completed both transfers. A second preview found both contents identical, with no changes pending.

A separate disposable Markdown file was added and updated on the device. Both uploads succeeded. History showed the previous pCloud bytes. Concurrent edits selected the newer pCloud copy, but the first replacement attempt failed because the desktop adapter rejected renaming a staged file over an existing target. The device file remained intact and its backup was readable from history.

After the desktop rename fix, a fresh preview and retry applied the newer pCloud content. History displayed the losing device version. When the device file was deleted and the pCloud version edited, the edited bytes returned to the device. A subsequent device deletion with no remote edits propagated to pCloud. The history view restored the deleted content to a separate file with identical bytes and left the original path absent. After removing the temporary recovered copy, the final preview showed both pre-existing files unchanged and no pending operations.

A second run with matching modification times confirmed that the default preference selected the pCloud edit. Deleting the synced test file on pCloud then removed its unchanged device copy. The local backup matched the deleted content. The final preview again found only the two unchanged original files.

A later Windows run confirmed that the existing configuration migrated to manual review with all triggers off. With automatic non-conflicts enabled, an independent note was copied while a two-sided conflict remained pending. The review displayed both text versions. Selecting the device version updated pCloud, and a second conflict resolved automatically with the pCloud policy. The losing content from both operations was verified in history. Removing the two test files required large-deletion confirmation. A fresh preview showed two unchanged original files and no pending changes.

The Windows status check showed the six grouped settings sections and local backup usage. Creating a temporary eligible note marked the vault pending in settings and the status bar with automatic triggers disabled. The pending indicator survived plugin reload. Removing the note and closing a read-only preview with no changes cleared the marker. No sync was applied in this check.

A [Windows restart test](performance.md#first-sync-after-restarting-obsidian) confirmed automatic startup previews in manual mode. Repeat the checklist with the candidate build. Independent accounts, revocation, foreground timing, clickable alerts, diff layout and time-based policies still need device coverage.

## Authorization and release decisions

- The [pCloud OAuth overview](https://docs.pcloud.com/methods/oauth_2.0/) describes long-lived tokens. The [authorization reference](https://docs.pcloud.com/methods/oauth_2.0/authorize.html) does not specify the polling request's expiry, replay handling or binding to a client instance. The public client ID and random request ID are the polling inputs. Treat possession of the authorization URL as potentially sufficient to obtain access. Keep browser history, clipboard, screen captures and logs private. Never paste the URL or a token into a report.
- A five-minute client deadline, unique 160-bit IDs, cancellation and vault-local attempt tracking limit stale responses. These measures cannot invalidate a provider-side grant. Provider-side behavior is outside the beta acceptance criteria.
- [Obsidian desktop 1.11.5](https://obsidian.md/changelog/2026-01-20-desktop-v1.11.5/) documents OS-backed storage encryption. [Mobile 1.11.5](https://obsidian.md/changelog/2026-01-20-mobile-v1.11.5/) does not establish the same Android guarantee. Other installed plugins in the same vault can access its Keychain. Trust only the test plugin in this vault.
- To revoke, open pCloud web account settings, find the connected application under linked accounts or app permissions, and remove its authorization. Verify the old session can no longer list the folder, then **Disconnect** in ClearSync. If no control is available, contact pCloud support. Record the actual steps and scope of revocation on the test account. Disconnect alone clears only this vault's saved credential.
- Confirm the approved distribution key, its consent text, regions, independent-account access and all results above before a tagged public preview. Changing the client ID isolates old sessions, folder choices and recovery history. Do not ship the test ID.

## Device checklist

1. Install the [test package](manual-install.md). Select **Manual review** before testing previews. Record the commit, OS, Obsidian and browser versions and account region. Use a separate empty test vault per device and a distinct disposable folder per run. Disable other sync tools. Never run both devices against the same folder simultaneously.
2. Try **Connect** and deny consent, then cancel another attempt. Try again and switch apps or interrupt connectivity. Wait over five minutes on one attempt and confirm it cannot complete. Restart and retry successfully. Repeat with another test account. Check the consent text and confirm the session survives restart but is absent from a second vault.
3. In pCloud, make a nested test folder visible to the app containing only a small file named `remote.md`. In the vault create `notes/local.md` and a small image. Choose the nested folder by name. Run **Sync**. Expect one download and two uploads, apart from any additional test files. If listing or reading fails, stop and report the stage. Close the preview once and verify no files changed.
4. Preview again and apply. Check all three files on both sides, including image bytes. Restart and preview again. Expect only skips. Switch to a second empty root and inspect its initial plan without applying it. Return to the first root and verify its history.
5. Edit the same note differently on each side several seconds apart. Confirm that the newer content is suggested and choose a version. Test equal timestamps with automatic newest and oldest policies if the device allows. Both should defer. Change a target after preview and expect a stale-plan stop. Start a fresh preview.
6. Delete a synced note on one side and edit it on the other. Approve restoration of the edited note and check both sides. Delete it again without editing the survivor. Check the planned deletion and apply. Open **History and recovery** and restore the prior note to a separate filename. Check the original path stays absent.
7. Add 20 small disposable files. Check the second confirmation is required. Cancel during transfer or turn off networking. Restart and replan. Confirm previously completed files are intact and incomplete transfers have no final filenames. Check staged leftovers only after sync has stopped.
8. Move a nested folder and rename a note. Review the resulting additions and deletions. Check attachment hashes and restore an old version. On two devices sharing a disposable root, edit the same note offline. Sync one device at a time. Include an unrelated change and verify it syncs while the conflict waits for review in automatic non-conflict mode.
9. Enable one trigger at a time. Test startup, foreground return, edits and interval checks. In manual mode, open the review from the notice and desktop status bar. Verify text comparison on a narrow screen, automatic closing after success and persistent error or deferred status. Disable debug mode after recording timings.
10. Verify provider revocation and disconnect. Report only step numbers, pass/fail, platform versions, region, sanitized error codes and unexpected counts. Omit file paths, note contents, credentials and authorization links.

Record each run under [device verification](https://github.com/s-titanium-74/obsidian-pcloud-clearsync/issues/48). Use a separate row for each device and region. Include independent-account results without account identifiers.

| Commit and ZIP checksum | OS, Obsidian, browser | Region and grant | Steps passed | Failed or skipped steps and sanitized observations |
| --- | --- | --- | --- | --- |
| | | | | |

## Troubleshooting

- **Connect is unavailable** — install a build configured with the intended public client ID. If Keychain is unavailable, check the Obsidian version and vault. No plaintext fallback is supported.
- **Approval stalls** — cancel and start a fresh attempt with working connectivity. An old approval may still need provider-side revocation.
- **Folder missing** — confirm the account, region and grant. A dedicated-folder app may show only that directory. Reselect the intended root. Never treat a failed listing as an empty folder.
- **Download or transport error** — record the stage and numeric code. [pCloud documents restrictions on web downloads](https://docs.pcloud.com/methods/streaming/getfilelink.html). Content-server compatibility, redirects and WebView networking must be verified on real devices. Do not bypass host checks.
- **Backup, storage or replacement failure** — stop concurrent editors, check free space, preserve the recovery directory and inspect history. Resolve permissions or capacity before retrying from a fresh preview. See [recovery limits](recovery.md).

## Large vault checks before claiming support

On both Windows and Android, use the same disposable data and connection for each build. Start small. Save a matching copy of the configuration and both file trees before testing a different build. Do not open new incremental checkpoints with the previous plugin.

1. Verify a cold manual preview, repeat it without changes and then restart the application normally. Record each duration separately. Record debug cache hits for each side. Repeat three times. Keep raw debug text private.
2. Increase to 1,000 files, then to 10,000 only if device storage, memory and data allowance permit. Note the WebView version, storage failures and any large repeat downloads. Stop on a crash, missing file or unexpected deletion. Mobile can require local reads even when the remote cache fits.
3. In a separate copy, exercise uploads, downloads, deletions and a conflict. Cancel during a multi-file sync, restart, verify the plan and restore a separate backup. Confirm bytes against independent copies.
4. Report sanitized medians, counts, interruptions and device limitations in [#48](https://github.com/s-titanium-74/obsidian-pcloud-clearsync/issues/48). Compare with the [synthetic baseline](scale.md) only to explain differences in workload.

## Local replacement device checks

Use a disposable vault. Repeat on Windows and Android with an adapter that refuses to overwrite an existing name. Earlier Windows results used a different replacement implementation.

1. Replace an existing nested note and a binary attachment from pCloud. Check the final hashes, the original bytes in history and the absence of temporary originals and the replacement record. Verify a second preview is clean.
2. Repeat the Markdown update with incoming links, two open tabs and the file-change trigger enabled. Verify both tabs stay open, both editors update, links still resolve and the sync does not repeat. Test LF and CRLF notes. Type in one tab immediately before applying a change. Verify unsaved input survives, the note stays pending and an unrelated file syncs. Save the note and review the next plan for conflicts. Keep independent copies and stop before applying any unexpected deletion.
3. Repeat with a locked destination or revoked write permission where possible. Restore permission and relaunch. Check that the original or verified replacement survives and that recovery runs before automatic checks. Inspect history before retrying.
4. Exercise restart with a simulated interrupted operation in a test build. Verify that a missing target and intact temporary original lead to local restoration before the first preview. Change the target while stopped and confirm sync is blocked with both versions preserved.

## Shared package runtime checks

Use the same ZIP and checksum for Windows and Android. Start with a disposable vault, Manual review and all triggers off. Record the candidate commit and the observed behavior in [#48](https://github.com/s-titanium-74/obsidian-pcloud-clearsync/issues/48).

1. Enable the plugin and check for module load errors on each device. Run two previews of unchanged notes with debug logging enabled. Android should read local files again while reusing eligible remote hashes. Windows should reuse local hashes where native metadata has sufficient precision. Repeat after restarting the app.
2. On Windows, verify a same-size edit with a restored timestamp is detected. Check that a symbolic link to a disposable file stops preview. Remove the test link before continuing. Do not point links at private data.
3. Enable only the foreground trigger. On Windows check window focus and visibility changes. On Android switch apps and return, checking visibility-based detection. Verify one check per transition after coalescing. Repeat with alternate UI layouts where available. The runtime determines filesystem access and focus handling.
4. Complete the [replacement checks](#local-replacement-device-checks) on both devices. A mobile layout on desktop exercises the desktop runtime. The Android smoke test did not cover these replacement cases.
