# Install or update the test plugin

Use a new, disposable vault on Obsidian 1.11.5 or later. The Windows and Android smoke tests are pending. Keep other synchronization services off for this vault.

## Install a test ZIP

1. Extract the ZIP. It contains a folder named `pcloud-clearsync` with `main.js` and `manifest.json`.
2. On Windows, open the vault folder in File Explorer. Copy that plugin folder into `.obsidian/plugins/`. Create the plugins directory if needed.
3. On Android, use a disposable vault in shared device storage. Enable hidden folders in the file manager or transfer the files over USB from a computer. Use the same directory layout as on Windows.
4. Check the final path is `.obsidian/plugins/pcloud-clearsync/main.js` beside the manifest. Substitute your configured vault settings directory if customized.
5. Open **Settings → Community plugins**, allow community plugins in the test vault, restart Obsidian if necessary and enable **ClearSync for pCloud**. Follow the [device checklist](verification.md).

For updates, disable the plugin, replace both files together and enable it again. To uninstall, disconnect, revoke access and disable the plugin before removing its folder. Backup files and history in the separate configuration subdirectory remain until removed manually.

## Build from source

Use Node.js 24 and npm in the repository root. Run `npm ci` then `npm run check`. The two installation files are in `dist/`. An unconfigured build allows local checks but disables Connect.

For a configured build set the environment variable `PCLOUD_APP_KEY` to the **public client ID** before running `npm run build`. Never supply a secret or token. Changing the key requires reauthorization and introduces a separate sync history. Keep the original build if you need its recovery history. The test app may only see its app folder.

To create a ZIP and SHA-256 checksum run `npm run package` with Python 3 available as `python3` and the public key configured. Use a clean checkout for traceability. For release candidates, set the repository variable `PCLOUD_APP_KEY` to the approved public key and tag a reviewed commit with `v` followed by the manifest version. The checks workflow validates the tag and uploads the versioned package as an Actions artifact. Public release requires a separate review of the [verification gates](verification.md).
