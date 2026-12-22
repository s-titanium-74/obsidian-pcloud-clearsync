# GitHub beta release checklist

The target is a manually approved GitHub beta for Windows and Android. No tag, release or community listing is created by a normal merge. Do not publish the test client ID.

## Before tagging

1. Review the [pre-release findings](beta-review.md) and [security assumptions](../SECURITY.md). Review the [production client results](verification.md#production-client-smoke-tests) and the device checklist. The maintainer accepted the reported Windows and Android smoke tests for the personal-use beta, including US and EU sync, independent-account sync, reauthorization and recovery after a network interruption. Provider and Obsidian implementation details are outside the beta acceptance criteria. Record any untested device cases and track follow-up in #21, #22 and #48.
2. Confirm the production app is restricted to its dedicated folder. Supply its public client ID as the repository Actions variable `PCLOUD_RELEASE_APP_KEY`. Verify the app directory in pCloud Drive and set `PCLOUD_RELEASE_APP_FOLDER_NAME` to its name under Applications for the path shown in settings. The existing `PCLOUD_APP_KEY` repository variable is reserved for identifying the test client. Check both IDs against the provider console. Never put client secrets or bearer tokens into either variable. A different client ID requires fresh authorization and separate history. Preserve old recovery data and the build needed to open it.
3. Review the default application mode with a new vault. Confirm automatic triggers and debug mode start off. Verify the minimum supported Obsidian version, test upgrades with saved settings and exercise rollback. Include the [concurrent editing limitation](../README.md#personal-use-across-devices) in the personal-use beta release notes. Resolve other data-loss findings before release.
4. Set the same bare numeric version in `manifest.json`, `package.json` and the root package lock entry. Update [the changelog](../CHANGELOG.md), release notes, support matrix and README. Review the diff and merge through a PR.
5. From a clean checkout use Node 24 and Python 3. Run `npm ci`, `npm run lint`, `npm run check` and `python3 test/package_smoke.py`. Run the [scale tests](scale.md) separately. Package a candidate with the approved public ID and test that exact build on both platforms. Record commit and checksums.

## After explicit release approval

Tag the approved commit with the exact manifest version, without a leading v. CI checks the version and embedded client ID and produces an Actions artifact. It does not publish a GitHub release. Download the artifact, verify the ZIP checksum and compare the extracted plugin files with the individual assets and the tested candidate. Attach `main.js`, `manifest.json`, `styles.css`, the ZIP and checksum to a GitHub prerelease. Include the test scope, known limitations, update and recovery instructions. Confirm installation from the downloaded files in a fresh disposable vault.

Community directory submission is a separate decision. Confirm the [desktop runtime guard](beta-review.md#keeping-android-support-during-directory-review) is acceptable for the shared package before submitting. Follow the [current submission steps](https://docs.obsidian.md/plugins/releasing/submit-plugin) and [developer policies](https://docs.obsidian.md/community-directory/developer-policies). Revisit the published release type, manifest, compatibility and required disclosures before submission.

## Rollback

Stop sync on every device. Save independent copies of the vault, remote tree, configuration, plugin settings and archive. Disable the plugin. Replace the plugin assets as a set with a verified earlier build using the same client ID and compatible data formats. Keep the previous stylesheet only if that build shipped it. Verify in a disposable copy with automatic triggers off before enabling normal usage. If data formats differ, preserve the originals and restore a matching snapshot in isolation. Rolling back code does not undo synced edits or restore deleted data.
