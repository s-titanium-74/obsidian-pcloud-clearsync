# Security and data safety

ClearSync is experimental. Use disposable vaults and accounts, keep separate backups and disable other sync services for the same vault.

## Reporting

If GitHub offers **Report a vulnerability** on this repository, use it for sensitive reports. Otherwise request a private contact channel in a public issue without disclosing sensitive details. Never post live tokens, authorization or download URLs, request IDs, personal paths or note contents. Include the affected commit and a minimal description using synthetic data.

If authorization details were exposed, revoke the grant in pCloud and disconnect the plugin on each affected device. If files appear missing, stop sync on all devices, preserve both trees and the recovery archive and inspect the history before retrying.

## Trust boundaries

- The public app key identifies the app. The browser authorization URL contains a random request ID. Keep the complete URL private. Only the regional pCloud API receives the bearer token from plugin code. The plugin validates the responding region and account before storing a session in Obsidian SecretStorage. Other plugins in the same vault must be trusted.
- The plugin starts requests over HTTPS. The WebView requests reject redirects and omit cookies. Native download-link and content requests have fewer controls. See [connection details](docs/cloud.md) and [open release gates](docs/verification.md).
- The recovery archive and scan metadata are local and unencrypted. Checksums detect accidental damage. They do not authenticate a writer with local access. A privileged local writer, a malicious plugin or an untrusted device is outside the trust model.
- Preview and apply each list the trees. File changes use fresh content checks and verified backups. A separate editor or device can still write between a final check and a rename or deletion. The archive cannot recover an unseen concurrent version. Sync one device at a time.

## Provider questions before public distribution

The [pCloud authorization reference](https://docs.pcloud.com/methods/oauth_2.0/authorize.html) describes code and token flows. The preview relies on a polling flow whose server guarantees still need confirmation. The [OAuth overview](https://docs.pcloud.com/methods/oauth_2.0/) describes non-expiring tokens. Local timeout and disconnect cannot revoke server access.

Ask pCloud to confirm production support for polling with a public client ID and app-folder access, pending request lifetime, binding to the initiating client, behavior after redemption or cancellation, and grant revocation across devices. Confirm whether authenticated download-link requests can redirect, and how supported clients should handle redirects. Obtain Android storage guidance from Obsidian. Track answers and sanitized device checks in issues #20 and #48.
