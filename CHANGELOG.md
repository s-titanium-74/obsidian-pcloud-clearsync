# Changelog

## Unreleased

The current build is for testing. No public release has been approved.

- Connect a vault to a selected pCloud folder and preview changes on both sides.
- Review individual files, compare text, defer conflicts or configure automatic policies.
- Start checks on startup, foreground, file changes or a timer. Inspect pending work and optional local diagnostics.
- Load native filesystem checks and listen for window focus only in the desktop app, independent of the selected layout.
- Reuse verified hashes across restarts and fetch the remote tree recursively.
- Compress large scan caches within the existing storage limit and write smaller incremental checkpoints. Review [checkpoint compatibility](docs/recovery.md#checkpoint-compatibility) before upgrading.
- Move existing local files aside with the Obsidian adapter and recover interrupted replacements before scanning.
- Back up replaced and deleted versions locally and restore separate copies.
- Require extra confirmation for large changes, validate saved state and stop on failed recovery writes.
- Package the plugin script, manifest and stylesheet together. iOS initialization is disabled.
