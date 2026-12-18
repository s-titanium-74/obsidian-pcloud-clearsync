# Pre-release review

Scope covers the source, synthetic tests and distribution workflow for [#51](https://github.com/s-titanium-74/obsidian-pcloud-clearsync/issues/51). The [device checklist](verification.md) records separate evidence. This review does not authorize distribution.

## Data safety

- The engine rebuilds the plan on apply, checks both sides, backs up the previous target and rechecks the source. Local and remote stores verify staged bytes and recheck the target before replacing it. A stale file, failed backup or failed verification stops the operation. Files already committed stay committed. Reopen the preview after interruption.
- The last check and the final rename or deletion are separate operations. An edit in that interval can be lost. A backup can contain only the version the plugin actually read. Keep one device syncing at a time and avoid editing during apply. Confirm Android replacement behavior, storage exhaustion and recovery on a disposable vault.
- After cancellation, interrupted remote staging can leave hidden files. Confirm ownership before any cleanup. Do not remove the archive or hand-edit checkpoints to unblock sync. Verify restoration after upgrade and keep a matching pre-upgrade copy for rollback.
- A new setup applies independent changes, including deletions, when sync is invoked. Optional triggers start off. Review these defaults and the large-change prompt with testers. Cached hashes never authorize a replacement on their own.

## Authentication and privacy

- The browser request carries the public client ID and a random polling ID. The plugin checks the regional response and account before saving the credential through SecretStorage. Connection errors expose selected numeric codes. Tests cover invalid regions, revoked-grant responses, late cancellation and masking transport errors.
- WebView fetch omits credentials and referrers and rejects redirects. Native download-link calls carry the token in the regional POST body. The initial content URL must use an allowed pCloud host. Native redirect and cancellation controls remain limited. Confirm [provider assumptions](../SECURITY.md) before release. App approval alone does not establish polling guarantees.
- Debug diagnostics are local. Configuration, archive and cache can expose paths or contents to anyone with vault access. Use trusted plugins and avoid sharing raw logs, signed URLs or vault configuration.

## Community directory

Checked against the [submission requirements](https://docs.obsidian.md/community-directory/submission-requirements-for-plugins), [developer policies](https://docs.obsidian.md/community-directory/developer-policies) and [submission steps](https://docs.obsidian.md/plugins/releasing/submit-plugin).

| Check | Finding |
| --- | --- |
| Repository and disclosures | Public source, README, MIT license and manifest present. The README describes the account requirement, network use, destinations, local storage and test scope. |
| Metadata and commands | Short action-oriented description ending in a period, no funding link, command IDs omit the plugin ID. Confirm minimum version 1.11.5 against the candidate. |
| Platform compatibility | **Submission blocked.** Desktop code uses Node filesystem calls for link checks, high-resolution metadata and replacement. The manifest permits Android. Resolve [#52](https://github.com/s-titanium-74/obsidian-pcloud-clearsync/issues/52) before submission. A desktop runtime check alone does not meet the published manifest rule. |
| Release | Verify a matching numeric tag, public release and separate script, manifest and stylesheet assets after beta testing. Submit through the Community directory with the repository owner's linked GitHub account. |

## Tooling

Two lint warnings remain. WebView fetch retains explicit redirect, cookie and abort controls. The settings tab uses the API available in the pinned Obsidian typings. Review both before submission. ESLint 9 is deprecated. The locked SDL, import and React lint plugins exclude ESLint 10 in their peer ranges. Recheck compatibility before upgrading. Run npm audit again when cutting a candidate.
