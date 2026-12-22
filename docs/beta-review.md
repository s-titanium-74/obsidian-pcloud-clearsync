# Pre-release review

Scope covers the source, synthetic tests and distribution workflow for [#51](https://github.com/s-titanium-74/obsidian-pcloud-clearsync/issues/51). The [device checklist](verification.md) records separate evidence. This review does not authorize distribution.

## Data safety

- The engine rebuilds the plan on apply, checks both sides, backs up the previous target and rechecks the source. Local writes verify staged bytes. Remote writes can use [provider metadata](cloud.md) to verify staging and installation. Both stores recheck the target before replacing it. A stale file, failed backup or failed verification stops the operation. Files already committed stay committed. Reopen the preview after interruption.
- The last check and the final rename or deletion are separate operations. An edit in that interval can be lost. A backup can contain only the version the plugin actually read. Keep one device syncing at a time and avoid editing during apply. Confirm Android replacement behavior, storage exhaustion and recovery on a disposable vault.
- After cancellation, interrupted remote staging can leave hidden files. Confirm ownership before any cleanup. Do not remove the archive or hand-edit checkpoints to unblock sync. Verify restoration after upgrade and keep a matching pre-upgrade copy for rollback.
- The first sync requires review. Once setup finishes, the default mode applies independent changes, including deletions, when sync is invoked. Optional triggers start off. Review these defaults and the large-change prompt with testers. Cached hashes never authorize a replacement on their own.

### Pre-beta audit (#61)

- A simulated concurrent pCloud writer replaced a file between the last check and the rename request. The server accepted the overwrite before the client noticed a different deleted ID. A simulated external local save during a pending delete also disappeared. The backup contained only the earlier contents. Remote version recovery is unverified. The personal-use beta accepts both cases as a [documented limitation](../README.md#personal-use-across-devices). Revisit [#62](https://github.com/s-titanium-74/obsidian-pcloud-clearsync/issues/62) if users report lost edits or request concurrent editing support.
- Markdown preparation now checks invalid text and unavailable notes before allocating an archive backup. Repeated deferrals in these cases leave backup usage unchanged. Tests inject saves during preparation and a short copy when storage is exhausted. Unexpected versions after restart still require manual review.
- The automated suite covers interrupted writes, retention, storage limits, expired backups, stale plans and large-change confirmation. Device checks and production authorization remain separate release requirements.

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
| Platform compatibility | One shared Windows and Android package with desktop-only filesystem checks. Verify devices in [#48](https://github.com/s-titanium-74/obsidian-pcloud-clearsync/issues/48). Confirm directory eligibility before submission under [#27](https://github.com/s-titanium-74/obsidian-pcloud-clearsync/issues/27). |
| Release | Verify a matching numeric tag, public release and separate script, manifest and stylesheet assets after beta testing. Submit through the Community directory with the repository owner's linked GitHub account. |

## Keeping Android support during directory review

The [submission requirements](https://docs.obsidian.md/community-directory/submission-requirements-for-plugins) specify a desktop-only manifest for plugins using Node APIs. The [Obsidian October mobile checklist](https://docs.obsidian.md/oo/plugin) and [official ESLint rule](https://github.com/obsidianmd/eslint-plugin/blob/master/docs/rules/no-nodejs-modules.md) describe conditional runtime loading in mobile-compatible plugins. These sources leave the outcome of a new submission uncertain.

Under [#52](https://github.com/s-titanium-74/obsidian-pcloud-clearsync/issues/52), ClearSync keeps `isDesktopOnly: false`. Only the Electron app with a filesystem adapter exposing a base path loads `fs` inside the native stat method. `Platform.isDesktopApp` controls that call and window focus handling. `Platform.isDesktop` selects status bar or ribbon presentation. Android hashes local files on every scan and retains remote cache reuse. iOS exits before registration. See the [runtime checks](verification.md#shared-package-runtime-checks).

We compared the pinned [Obsidian 1.11.4 declarations](https://www.npmjs.com/package/obsidian/v/1.11.4) with [1.16.0](https://www.npmjs.com/package/obsidian/v/1.16.0) and the behavior in [the Windows test](verification.md#windows-preview-run).

| Desktop use in `src/local.ts` | Alternative and remaining gap |
| --- | --- |
| Native file identity and change time for cached hashes | Hash local bytes again on each scan, as on mobile. Retain remote caching. Adapter `Stat.ctime` is creation time. Size and modification time alone can miss edits. |
| Reject symbolic links before traversal or mutation | The public stat fields do not identify links. The newer `TExternalFile.getRealPath()` applies to external files and cannot verify ordinary vault ancestors. |
| Replace an existing file with verified staged bytes | `Vault.process` can update plaintext with a synchronous check. Neither `modifyBinary` nor adapter rename documents equivalent atomic replacement for arbitrary bytes. The Windows adapter previously refused overwrite by rename. [#56](https://github.com/s-titanium-74/obsidian-pcloud-clearsync/issues/56) uses two adapter renames and a recovery record on both platforms. Test the gap between renames on devices. Deleting the target first would create a data-loss window. |

Prefer the shared package and confirm the runtime guard with reviewers before directory submission. If a single guarded build is ineligible, evaluate a desktop-only directory package and a separate Android build on GitHub. The latter would need a build-time exclusion of Node code, an explicit platform guard, documented updates and migration, and real Android replacement and recovery tests. Splitting distribution requires a separate decision. A shared build using only public APIs would first need a safe answer for both link handling and recovery after interrupted binary replacement.

### Draft question for Obsidian maintainers

> ClearSync for pCloud supports Windows and Android. On desktop only, it uses Node filesystem calls to reject symbolic links and validate local cache identity. Both platforms use the Obsidian adapter for recoverable file replacement. Does the directory permit a shared mobile-enabled manifest for these guarded calls? If a desktop-only manifest is required, which supported APIs can identify symbolic links in vault paths and detect same-size edits with restored timestamps?

## Tooling

Two lint warnings remain. WebView fetch retains explicit redirect, cookie and abort controls. The settings tab uses the API available in the pinned Obsidian typings. Review both before submission. ESLint 9 is deprecated. The locked SDL, import and React lint plugins exclude ESLint 10 in their peer ranges. Recheck compatibility before upgrading. Run npm audit again when cutting a candidate.
