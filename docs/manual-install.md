# Install or update ClearSync

Use a new, disposable vault on Obsidian 1.11.5 or later. Basic sync has passed on Windows and Android. [Device coverage](verification.md#production-client-smoke-tests) is partial. Sync is disabled on iOS. Keep other synchronization services off for this vault.

## Install from Community plugins

ClearSync is listed in the [Obsidian Community directory](https://community.obsidian.md/plugins/pcloud-clearsync).

1. Open **Settings → Community plugins** and enable community plugins if needed.
2. Select **Browse** and search for **ClearSync for pCloud**.
3. Select **Install**, then **Enable**.
4. Open **Settings → ClearSync for pCloud** and follow the setup guide.

For updates, select **Check for updates** under Community plugins and update ClearSync when a new version is available.

## Install from a ZIP

Download the ZIP from [GitHub Releases](https://github.com/s-titanium-74/obsidian-pcloud-clearsync/releases).

1. Extract the ZIP. It contains a folder named `pcloud-clearsync` with `main.js`, `manifest.json` and `styles.css`.
2. On Windows, open the vault folder in File Explorer. Copy that plugin folder into `.obsidian/plugins/`. Create the plugins directory if needed.
3. On Android, use a disposable vault in shared device storage. Enable hidden folders in the file manager or transfer the files over USB from a computer. Use the same directory layout as on Windows.
4. Check the final path is `.obsidian/plugins/pcloud-clearsync/main.js` beside the manifest and stylesheet. Substitute your configured vault settings directory if customized.
5. Open **Settings → Community plugins**, allow community plugins in the test vault, restart Obsidian if necessary and enable **ClearSync for pCloud**. Follow the [device checklist](verification.md).

For manual updates, disable the plugin, replace all three files together and enable it again. To uninstall, disconnect, revoke access and disable the plugin before removing its folder. Backup files and history in the separate configuration subdirectory remain until removed manually.

## Choose a sync folder

After connecting, ClearSync opens the picker if you still need a sync folder. To resume, choose **Choose folder** in **Set up ClearSync**. A suggested folder uses the vault name directly inside the dedicated pCloud app folder.

- **Create and use this folder** creates the suggested folder in pCloud and selects it. This action is separate from applying the first sync.
- **Use existing folder** selects the matching folder. Check its path carefully if several devices use similar vault names.
- **Choose another folder** opens the full picker. If ClearSync cannot safely suggest a name, use the full picker instead.

To change an existing destination, open **Settings → ClearSync for pCloud → Sync folder → Choose**. The full picker starts at the dedicated app folder, even when a subfolder is already selected.

1. Check **Saved sync folder** at the top. A **Current** label identifies that folder when it appears in the list.
2. Click or tap a folder row to open it. Select a name in the path above the list to go back to that level.
3. To create a subfolder, choose **New folder**, enter a name and select **Create**. ClearSync creates it in pCloud immediately and opens it.
4. Check the full destination path below the list. **Use this folder** saves that location. **Cancel** keeps the previous selection. Any folders you created remain in pCloud.

The whole vault participates in the next sync. Changing the folder does not move existing files. Each folder ID has its own history. For a new destination, pause automatic triggers and select **Manual review** before switching. Avoid alternating between a folder and its descendant because their contents overlap. The displayed account path uses the configured app folder name and the path at selection time. If a folder has been renamed, reopen the picker to check the current path.

## Build from source

Use Node.js 24 and npm in the repository root. Run `npm ci` then `npm run check`. The three installation files are in `dist/`. An unconfigured build allows local checks but disables Connect.

For a configured build set the environment variable `PCLOUD_APP_KEY` to the **public client ID** before running `npm run build`. Set `PCLOUD_APP_FOLDER_NAME` to the matching directory name inside pCloud Drive’s Applications folder. This display hint does not grant access or change API paths. When omitted the UI shows a placeholder. Never supply a secret or token. Changing the key requires reauthorization and introduces a separate sync history. Keep the original build if you need its recovery history. The test app may only see its app folder.

To create a ZIP and SHA-256 checksum run `npm run package` with Python 3 available as `python3` and the public key configured. Use a clean checkout for traceability. Follow the [release and rollback checklist](release.md) for tagged builds. The test client ID is reserved for local testing.
