# pCloud OAuth feasibility test

[Issue #1](https://github.com/s-titanium-74/obsidian-pcloud-clearsync/issues/1) tracks provider behavior and the Windows and Android device runs. Use a disposable pCloud account, OAuth app and Obsidian vault for each run. The PoC uses read-only `userinfo` and an optional file metadata check. The OAuth grant itself may allow broader access to the test account.

## Findings and decision

- **Use direct polling for ClearSync development.** The tester confirmed that the app-key-only `poll_token` flow obtained a token directly from pCloud and completed read-only `userinfo` on Windows and Android. Both runs used no operator relay, app secret or Obsidian callback. The responding regions were unreported. Provider-side request ID protections remain open.
- pCloud documents a code in the redirect query and an implicit bearer token in the redirect fragment. The tested US code exchange required `client_secret` even with the correct S256 verifier. With the secret supplied, the exchange succeeded with the correct verifier, an unrelated verifier, and the verifier omitted. The tested configuration therefore lacks effective S256 enforcement. [Authorization](https://docs.pcloud.com/methods/oauth_2.0/authorize.html) · [Token exchange](https://docs.pcloud.com/methods/oauth_2.0/oauth2_token.html)
- The approved test app advertised a dedicated app folder on its consent screen. Its direct code callback reached the Windows plugin at `obsidian://pcloud-clearsync-auth`. The direct implicit callback also reached the plugin, which rejected it for missing state before making any API call. Redirect matching variants and Android delivery remain pending. [pCloud Android SDK setup](https://github.com/pCloud/pcloud-sdk-java#getting-started) · [Obsidian callback API](https://github.com/obsidianmd/obsidian-api/blob/master/obsidian.d.ts)
- Unauthenticated HTTPS transport probes reached the US and EU API hosts. On both, a form POST to `oauth2_token` without a code returned pCloud result 1128, and a form POST to `userinfo` with a synthetic invalid token returned result 2094. The latter returned `Access-Control-Allow-Origin: *` for an example Obsidian origin. Authenticated `userinfo` subsequently succeeded from Windows on the US host. Authenticated EU access and the Android comparison of web and native requests remain unconfirmed.
- Obsidian marks `SecretStorage` as available from 1.11.4. The PoC requires 1.11.5, the public release whose desktop notes document OS-backed disk encryption. On Android, the PoC read the synthetic Keychain entry before and after restarting Obsidian. The tester reported that the entry was absent in a second Android vault. Encryption at rest remains unverified on Android. Obsidian describes the store as vault-specific and accessible to plugins in that vault. [API declarations](https://github.com/obsidianmd/obsidian-api/blob/master/obsidian.d.ts) · [Desktop 1.11.5](https://obsidian.md/changelog/2026-01-20-desktop-v1.11.5/) · [Mobile 1.11.5](https://obsidian.md/changelog/2026-01-20-mobile-v1.11.5/) · [Secret storage guide](https://docs.obsidian.md/plugins/guides/secret-storage)
- **Keep the callback flows diagnostic only.** The tested code flow fails the requirements for a public client without a distributed secret and with enforced S256. A private-use scheme can be intercepted by another app, and the plugin cannot claim exclusive ownership of the shared `obsidian://` scheme. Implicit mode exposes the bearer token to the browser and OS handoff. pCloud documents that its OAuth tokens do not expire. [RFC 8252 §§7–8](https://www.rfc-editor.org/rfc/rfc8252.html#section-7) · [RFC 9700 §2.1](https://www.rfc-editor.org/rfc/rfc9700.html#section-2.1) · [pCloud OAuth overview](https://docs.pcloud.com/methods/oauth_2.0/)

## Test matrix

Each device run should record OS version, browser and version, Obsidian version, pCloud region, test mode, and the result at each stage. Use `Pending` for untested cases and record the reason if blocked.

| Mode or check | Windows | Android |
| --- | --- | --- |
| Direct `poll_token` with app key only, followed by read-only `userinfo` | Passed | Passed on a subsequent attempt after an initial transport error |
| Direct polling with the same app key and a separate account | Pending | Pending |
| Dedicated app folder metadata (`/sample.png`) | Pending | Passed |
| Direct code + S256, correct verifier, blank secret | Callback delivered. US token exchange rejected with pCloud result 1073 | Pending |
| Direct code + S256, wrong verifier, blank secret | Pending | Pending |
| Direct code + S256, missing verifier, blank secret | Pending | Pending |
| Direct code, no PKCE, with and without disposable secret | Pending | Pending |
| Direct code + S256, three verifier cases, with disposable secret if needed | Correct, wrong, and omitted verifier each exchanged successfully and passed `userinfo` | Pending |
| Direct implicit callback, fragment and read-only API | Callback delivered without state. Rejected before the API check | Pending |
| Synthetic query/fragment probe, app running and fully stopped | Query present, fragment absent in both runs | Pending |
| Two vaults, cancellation, denial, network interruption and retry | Pending | Pending |
| SecretStorage presence, vault scope and restart persistence | Test value readable in the original vault before and after restart, missing in the second vault | Test value readable before and after restart, absent in the second vault |
| US authenticated API (`api.pcloud.com`, location 1) | Read-only `userinfo` succeeded with tokens obtained using the test app secret | Pending |
| EU authenticated API (`eapi.pcloud.com`, location 2) | Pending | Pending |

The Windows tester opened the synthetic marker link from a local HTML page in the default browser. The plugin reported `fragment absent` with Obsidian running and again after fully exiting and reopening it through the link. The marker notice in those runs indicates that the query marker reached the plugin. This makes direct implicit token delivery unlikely on the tested path. The Windows, browser, and Obsidian versions were unrecorded.

In a separate live implicit run, Obsidian reported `Rejected callback: state missing. The callback parameters may have been dropped.` pCloud documents that both state and the token travel in the fragment. The result is consistent with the synthetic marker runs and confirms the direct Windows path could not complete implicit authentication. The callback was rejected before the PoC checked for a token or called `userinfo`.

The Windows tester started a fresh authorization attempt for each S256 case. The secretless attempt reached the US exchange and returned HTTP 200 with pCloud result 1073. A separate credential-free request with synthetic parameters produced the same result, whose response identified the missing `client_secret`. All three attempts with the disposable secret reached the read-only API successfully. Each authorization request included a fresh S256 challenge. The wrong-verifier attempt submitted an unrelated verifier to the exchange, and the omitted-verifier attempt sent no verifier.

The Windows tester added the synthetic Keychain entry in one vault. The PoC read the expected value before and after restarting Obsidian. It reported the entry missing in the second vault, and the value was still readable in the original vault on return. This run checked persistence and vault scope. Disk encryption is documented by Obsidian and was unverified on the test device.

## 1. Register a disposable pCloud app

1. Sign in to the [pCloud developer console](https://docs.pcloud.com/my_apps/), open **My Apps**, and create a test app. Follow the console prompts for the app name, publisher and description. Keep the app key available locally. Use the app secret only for the diagnostic controls below. [Official setup checklist](https://github.com/pCloud/pcloud-sdk-java#getting-started)
2. Add only `obsidian://pcloud-clearsync-auth` as a redirect URI. Record the console outcome and the saved URI after reopening the app's configuration. Record whether the flow can actually return to Obsidian in a separate result.
3. With the exact value still registered, compare the request using the exact URI with one using a trailing slash and one with a different action. For these comparisons, start a fresh **code** authorization in the browser using the test app key and the selected `redirect_uri`. Use the [authorize endpoint](https://docs.pcloud.com/methods/oauth_2.0/authorize.html) with `response_type=code`, URL-encode the redirect value, and record where pCloud accepts or rejects each variant. If consent appears, use only the disposable account and the controlled Obsidian scheme. If the alternate URI never reaches the PoC, record the browser's observed handoff or error separately. Record any format or match rule you directly observed. Registration success and a consent screen by themselves leave redirect behavior unresolved.

## 2. Install and run the PoC

1. On each device, use Obsidian 1.11.5 or later. Copy `manifest.json` and `main.js` from this directory to the test vault's `.obsidian/plugins/pcloud-clearsync-oauth-poc/` directory. Enable **ClearSync OAuth PoC** under **Settings → Community plugins**. Repeat in a second disposable vault for routing checks.
2. Choose the polling test or callback tests below. After updating the plugin, disable and re-enable it to reload the commands.

### Direct polling with an app key

The first Android attempt reported a transport error. A later run displayed `poll_token: read-only userinfo succeeded`. The initial cause and failure stage remain unknown. If the error recurs, run **Check pCloud network** in the foreground to compare WebView fetch (`web`) and Obsidian requestUrl (`native`) on each host. The command sends only a grant type to the token endpoint. `OK` means the endpoint returned the expected missing-code result 1128. A web-only failure suggests a WebView-specific restriction. If both paths work, check whether the original error occurred during polling or after token receipt, and whether switching apps interrupted the long request. This short probe cannot establish a specific cause or confirm authenticated access.

The PoC follows the client-side polling flow in the [official JavaScript SDK](https://github.com/pCloud/pcloud-sdk-js/blob/master/src/oauth/index.js#L51-L85). The plugin requests the token directly from pCloud using the app key and a request ID.

1. Run **Test pCloud poll_token**, enter the test app key and click **Open pCloud in browser**. The PoC creates a fresh 160-bit random request ID, opens pCloud authorization and starts one long-running HTTPS POST per regional host. Keep the authorization URL private because it contains the request ID.
2. Approve access with the test account and switch back to the same vault manually. Run **Show latest pCloud OAuth result**. Record the region and whether the PoC received a token and completed read-only `userinfo`. The PoC cancels the other request when a valid regional response arrives. It keeps the token in memory only.
3. Test denial, cancellation via **Cancel pCloud OAuth test**, timeout and a fresh retry separately. A single regional failure can leave the other request pending. The local attempt expires after five minutes. Restarting Obsidian discards it.

Before release, repeat the test with the same app key and a separate test account that does not own the app. Verify provider-side expiry, single use, and whether possession of the browser URL lets another client redeem the request. Local cancellation alone gives no evidence of provider-side invalidation. Keep request IDs, authorization URLs and tokens out of reports.

### Verify app folder access

The Android tester confirmed the successful sample check. Before the device test, pCloud Drive showed `Applications/ObsidianClearSync verification/sample.png` with a size of 1,910 bytes. The Android PoC queried `/sample.png` after direct polling and `userinfo` succeeded. This confirms that metadata can be read from the dedicated app folder using the OAuth token. File contents, write operations, and access beyond the dedicated app folder remain untested.

Place a test file named `sample.png` directly inside the dedicated pCloud app folder. In **Test pCloud poll_token**, enter the app key and select **Check sample.png**. After approval, the PoC checks `userinfo` and requests [file metadata](https://docs.pcloud.com/methods/file/stat.html) for `/sample.png` on the same regional host. Compare the reported size with the test file. A successful result establishes visibility within the app's API root. Access to other folders remains unverified. Record any error code separately from file absence.

### Direct callback tests

1. Run **Start pCloud OAuth test** in the command palette. Select the mode, enter the test app key, click **Prepare link**, and click **Open pCloud in browser**. Note whether the system browser opens, whether pCloud offers consent, whether the OS prompts to open Obsidian, which vault opens, and the result from **Show latest pCloud OAuth result**. A successful run ends with `read-only userinfo succeeded`. Record token exchange and `userinfo` separately if the second call fails.
2. Run the three S256 modes with the secret field blank. Each run needs a fresh code. In the omitted-verifier mode, the authorization request still contains the S256 challenge. For diagnosis, run the no-PKCE control both with and without the disposable secret. If the public-client result is inconclusive and the no-PKCE control with the secret succeeds, repeat the three S256 cases using that same disposable secret on each fresh attempt.
3. Interpret the three verifier results together. Correct must exchange successfully, and wrong and missing must fail at the exchange under otherwise identical conditions. A successful wrong or missing case demonstrates a lack of enforcement for that case. If all three fail, or a negative case fails during redirect, transport or `userinfo`, record effective PKCE as unverified. A success with a secret demonstrates a confidential-client exchange only.
4. If public-client PKCE is unavailable or unverified, use **Token / Implicit** to test direct callback delivery with the disposable account. Record fragment delivery and read-only `userinfo` separately. Repeat authenticated checks with US and EU test accounts when available, and record the unavailable region if only one account is available.

## 3. Test device behavior and storage

Open this synthetic link from a test browser page or another application that launches external URIs:

```text
obsidian://pcloud-clearsync-auth?query_probe=1#fragment_probe=1
```

The PoC reports whether each marker reached the plugin and makes no API calls. Distinguish browser refusal, Obsidian opening without a handler notice, and a notice reporting a missing fragment. Run the marker with Obsidian running and fully stopped. During a separate real **code** attempt, fully close Obsidian before consent and record which vault opens and whether the callback is dispatched. A full process restart discards all pending state, so any delivered callback must be rejected. On Android, record how the app was stopped so backgrounding and process death can be distinguished.

| Case | Procedure and expected PoC behavior |
| --- | --- |
| Multiple vaults | Start in vault A and bring vault B to the foreground before finishing in the browser. Record which vault gets the callback. Only A can use the state. |
| Unsolicited or wrong state | Open `obsidian://pcloud-clearsync-auth?state=synthetic-invalid` without a test, then during a test. Expect no active test and state mismatch respectively. |
| Expiry | Leave consent open over five minutes, then finish. A delivered callback must be rejected. |
| Reuse | The local fixture replays a synthetic callback. On a device, also note any repeat delivery by the OS. Avoid copying or saving a live callback to manufacture a replay. |
| Cancellation | Close the browser and inspect whether Obsidian got a callback. Run **Cancel pCloud OAuth test** and start a fresh attempt. |
| Denial | Reject consent if offered. Record whether pCloud sends a denial callback or leaves the user in the browser. |
| Network interruption | Interrupt connectivity during browser authorization and, in a separate run, during return/API exchange. Record the failing stage, restore connectivity, then start a fresh attempt. |
| Keychain | In Obsidian's Keychain settings, create `clearsync-oauth-poc-check` with the synthetic value `clearsync-test-only`. Run **Check test Keychain entry** in vault A, restart and repeat. Check that vault B cannot see it unless separately added there, then remove the entry in settings. This tests availability, scope and persistence. Record any separately verified platform evidence about disk encryption. |

The PoC keeps OAuth credentials and pending state in memory. It consumes matching callbacks before any API call, uses HTTPS form bodies, rejects HTTP redirects and accepts only exact host/region pairs. Record only sanitized stage, status and provider error codes. Keep codes, tokens, state, full OAuth URLs and test-app secrets out of the report, logs, screenshots and Git. After the run, remove the test app's access from the disposable account and disable the PoC.

## Local checks

Run `node --test --test-isolation=none poc/oauth/main.test.js` from the repository root with Node.js 22 or later. The fixture checks callback validation, expiry and replay, the three verifier request variants, regional routing, safe diagnostics and Keychain access. Fixtures use synthetic data and mock all Obsidian APIs and network calls.
