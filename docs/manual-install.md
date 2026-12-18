# Build and install ClearSync manually

The plugin foundation supports Obsidian 1.11.5 or later on Windows and Android.
Use a test vault for installation checks while sync functionality is in development.

## Build from source

Install Node.js 24 and npm, clone the repository, and run these commands in the
repository root:

```sh
npm ci
npm run check
```

The checks compile TypeScript, bundle the production plugin, and run automated
tests. To rebuild the installation files alone, run `npm run build`.
The resulting files are `dist/main.js` and `dist/manifest.json`. Use both files
from the same build.

## Windows

1. Open a test vault in Obsidian.
2. In File Explorer, open the vault directory and create
   `.obsidian/plugins/pcloud-clearsync/` if it does not already exist.
3. Copy `main.js` and `manifest.json` from `dist/` into that directory.
4. In Obsidian, open **Settings → Community plugins**. If restricted mode is
   enabled, turn it off to allow community plugins. If necessary, reload Obsidian
   to refresh the list of installed plugins.
5. Enable **ClearSync for pCloud** and follow the smoke test below.

## Android

1. On a computer, follow the build instructions above.
2. On Android, create or open a local test vault in Obsidian and locate its
   directory in shared storage.
3. Use USB file transfer or a file manager that can show hidden folders to copy
   the two generated files into the vault's
   `.obsidian/plugins/pcloud-clearsync/` directory. Create the directory if
   necessary. If a file manager hides `.obsidian`, enable its hidden-files
   option or use USB transfer to an accessible local vault.
4. Open the test vault and follow the same **Settings → Community plugins**
   steps as on Windows. Reload Obsidian if the plugin is missing from the list.

If you customized the vault configuration folder using Obsidian's override
setting, use that folder in place of `.obsidian`.

## Smoke test

On both devices:

- Open the **ClearSync for pCloud** settings tab and confirm that it reports the
  current installation status.
- Open the command palette and run **ClearSync for pCloud: Show status**.
  Confirm that Obsidian shows the same message.
- Disable the plugin while its status notice is visible. The notice should
  disappear and the command should no longer be available.
- Enable the plugin again and confirm the command and settings tab return.

The current foundation performs no pCloud authentication, network requests, or
vault file changes. The settings tab describes that status.

To update, disable the plugin, replace both files in the same installation
directory, and re-enable it. To remove it, disable it and remove the
`pcloud-clearsync` plugin directory.
The [OAuth PoC](../poc/oauth/README.md) has a different plugin ID and can be
installed separately.
