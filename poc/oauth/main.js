const { Modal, Notice, Plugin, Setting, requestUrl } = require("obsidian");

const ACTION = "pcloud-clearsync-auth";
const REDIRECT_URI = "obsidian://" + ACTION;
const SESSION_MS = 5 * 60 * 1000;
const REQUEST_MS = 20 * 1000;

const MODES = {
  correct: "Code + S256, correct verifier",
  wrong: "Code + S256, wrong verifier",
  omitted: "Code + S256, omit verifier",
  baseline: "Code without PKCE (control)",
  token: "Token / Implicit (test account only)",
};

class ApiError extends Error {}

function randomValue() {
  return Array.from(crypto.getRandomValues(new Uint8Array(32)),
    byte => byte.toString(16).padStart(2, "0")).join("");
}

async function challengeFor(verifier) {
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(verifier));
  return btoa(String.fromCharCode(...new Uint8Array(digest)))
    .replaceAll("+", "-").replaceAll("/", "_").replace(/=+$/, "");
}

function regionFor({ hostname, locationid }) {
  if (hostname === "api.pcloud.com" && locationid === "1") return "US";
  if (hostname === "eapi.pcloud.com" && locationid === "2") return "EU";
  return null;
}

async function post(hostname, endpoint, fields, signal) {
  let response;
  try {
    response = await fetch("https://" + hostname + "/" + endpoint, {
      method: "POST",
      body: new URLSearchParams(fields),
      redirect: "error",
      credentials: "omit",
      referrerPolicy: "no-referrer",
      cache: "no-store",
      signal,
    });
  } catch {
    throw new ApiError(signal.aborted ? "Request aborted or timed out." : "Transport failed (network, CORS or redirect).");
  }

  let payload;
  try {
    payload = await response.json();
  } catch {
    throw new ApiError("Unreadable API response (HTTP " + response.status + ").");
  }
  if (!response.ok || payload?.result !== 0) {
    const result = Number.isSafeInteger(payload?.result) ? ", pCloud result " + payload.result : "";
    const oauthError = ["invalid_grant", "invalid_client", "invalid_request", "unsupported_grant_type"].includes(payload?.error)
      ? ", " + payload.error : "";
    throw new ApiError("API rejected request (HTTP " + response.status + result + oauthError + ").");
  }
  return payload;
}

// A missing code should produce pCloud result 1128. Never pass credentials to this probe.
async function probeTransport(hostname, native, signal) {
  const url = "https://" + hostname + "/oauth2_token";
  const body = "grant_type=authorization_code";
  const contentType = "application/x-www-form-urlencoded";
  try {
    const response = native
      ? await requestUrl({ url, method: "POST", contentType, body, throw: false })
      : await fetch(url, {
          method: "POST", body, headers: { "Content-Type": contentType },
          credentials: "omit", redirect: "error", cache: "no-store", referrerPolicy: "no-referrer", signal,
        });
    const data = native ? response.json : await response.json();
    if (data?.result === 1128) return "OK";
    return Number.isSafeInteger(data?.result) ? "result " + data.result : "unexpected response";
  } catch {
    return "failed";
  }
}

class PollModal extends Modal {
  onOpen() {
    this.setTitle("Test pCloud poll_token");
    const key = this.contentEl.createEl("input", { attr: { placeholder: "Test app key" } });
    const start = (checkSample) => {
      const clientId = key.value.trim();
      if (!clientId) {
        new Notice("Enter your pCloud test app key.");
        return;
      }
      this.close();
      this.plugin.poll(clientId, checkSample);
    };
    new Setting(this.contentEl)
      .setDesc("Approve in your browser, then return to this vault to see the result.")
      .addButton(button => button.setButtonText("Open pCloud in browser").onClick(() => start(false)));
    new Setting(this.contentEl)
      .setDesc("Authorize and check file metadata at the app root.")
      .addButton(button => button.setButtonText("Check sample.png").onClick(() => start(true)));
  }

  onClose() {
    this.contentEl.empty();
    this.plugin.modal = null;
  }
}

async function pollRegion(hostname, locationid, fields, signal) {
  const result = await post(hostname, "oauth2_token", fields, signal);
  if (result.locationid != null && String(result.locationid) !== locationid) {
    throw new ApiError("Inconsistent token region.");
  }
  if (typeof result.access_token !== "string" || !result.access_token) {
    throw new ApiError("Missing access token.");
  }
  return { hostname, token: result.access_token };
}

class StartModal extends Modal {
  onOpen() {
    this.setTitle("Start pCloud OAuth test");

    let mode = "correct";
    let clientId;
    let secret;
    let preparing = false;
    new Setting(this.contentEl).setName("Test mode").addDropdown(dropdown => {
      dropdown.addOptions(MODES).setValue(mode).onChange(value => { mode = value; });
    });
    new Setting(this.contentEl).setName("Test app key").addText(input => { clientId = input.inputEl; });
    new Setting(this.contentEl)
      .setName("Test app secret")
      .setDesc("Leave blank for public-client tests. Use a disposable secret only for diagnostic controls.")
      .addText(input => {
        secret = input.inputEl;
        secret.type = "password";
        secret.autocomplete = "off";
      });
    this.secret = secret;

    new Setting(this.contentEl).addButton(button => button.setButtonText("Prepare link").onClick(async () => {
      if (preparing) return;
      const id = clientId.value.trim();
      if (!id) {
        new Notice("Enter your pCloud test app key.");
        return;
      }
      const selectedMode = mode;
      const clientSecret = selectedMode === "token" ? "" : secret.value;
      secret.value = "";
      preparing = true;
      button.setDisabled(true);

      try {
        const state = randomValue();
        const verifier = ["correct", "wrong", "omitted"].includes(selectedMode) ? randomValue() : null;
        const url = new URL("https://my.pcloud.com/oauth2/authorize");
        url.search = new URLSearchParams({
          client_id: id,
          response_type: selectedMode === "token" ? "token" : "code",
          redirect_uri: REDIRECT_URI,
          state,
          force_reapprove: "1",
        }).toString();
        if (verifier) {
          url.searchParams.set("code_challenge", await challengeFor(verifier));
          url.searchParams.set("code_challenge_method", "S256");
        }

        if (!this.contentEl.isConnected) return;
        const link = this.contentEl.createEl("a", {
          text: "Open pCloud in browser",
          cls: "external-link",
          attr: { href: url.href, target: "_blank", rel: "noopener noreferrer" },
        });
        link.addEventListener("click", event => {
          event.preventDefault();
          if (!this.plugin.begin({ state, verifier, clientId: id, clientSecret, mode: selectedMode })) return;
          this.close();
          try {
            window.open(url.href, "_blank", "noopener,noreferrer");
          } catch {
            this.plugin.cancel("Could not open the browser. Start a fresh test.");
          }
        });
      } catch {
        new Notice("Could not prepare OAuth test. Web Crypto must be available.");
        preparing = false;
        button.setDisabled(false);
      }
    }));
  }

  onClose() {
    this.secret.value = "";
    this.contentEl.empty();
    this.plugin.modal = null;
  }
}

module.exports = class ClearSyncOAuthPoC extends Plugin {
  onload() {
    this.status = "No test started.";
    this.registerObsidianProtocolHandler(ACTION, params => this.handleCallback(params));
    this.addCommand({ id: "start", name: "Start pCloud OAuth test", callback: () => this.openTest(StartModal) });
    this.addCommand({ id: "poll", name: "Test pCloud poll_token", callback: () => this.openTest(PollModal) });
    this.addCommand({ id: "transport", name: "Check pCloud network", callback: () => this.checkNetwork() });
    this.addCommand({ id: "cancel", name: "Cancel pCloud OAuth test", callback: () => this.cancel("Test cancelled.") });
    this.addCommand({ id: "status", name: "Show latest pCloud OAuth result", callback: () => new Notice(this.status, 12000) });
    this.addCommand({ id: "keychain", name: "Check test Keychain entry", callback: () => this.checkKeychain() });
  }

  openTest(TestModal) {
    if (this.modal) return;
    this.modal = new TestModal(this.app);
    this.modal.plugin = this;
    this.modal.open();
  }

  async checkNetwork() {
    if (this.request || this.pending) {
      this.report("Wait for the current test or cancel it first.");
      return;
    }
    const request = new AbortController();
    this.request = request;
    this.report("Checking pCloud network access without credentials.");
    const results = [];
    const checks = [];
    for (const [region, host] of [["US", "api.pcloud.com"], ["EU", "eapi.pcloud.com"]]) {
      for (const native of [false, true]) {
        const label = region + (native ? " native" : " web");
        const index = results.push(label + " timeout") - 1;
        checks.push(probeTransport(host, native, request.signal).then(result => {
          results[index] = label + " " + result;
        }));
      }
    }
    const timeout = new Promise(resolve => request.signal.addEventListener("abort", resolve, { once: true }));
    const timer = window.setTimeout(() => request.abort(), REQUEST_MS);
    await Promise.race([Promise.all(checks), timeout]);
    window.clearTimeout(timer);
    if (this.request !== request) return;
    this.request = null;
    this.report(results.join("\n"));
  }

  async poll(clientId, checkSample = false) {
    if (this.request || this.pending) {
      this.report("Wait for the current test or cancel it first.");
      return;
    }
    const request = new AbortController();
    this.request = request;
    const expiresAt = Date.now() + SESSION_MS;
    const timer = window.setTimeout(() => request.abort(), SESSION_MS);
    const polls = new AbortController();
    request.signal.addEventListener("abort", () => polls.abort(), { once: true });
    let stage = "poll_token";
    try {
      // Match the SDK's 40-character ID with 160 bits from Web Crypto.
      const fields = { client_id: clientId, request_id: randomValue().slice(0, 40) };
      const url = new URL("https://my.pcloud.com/oauth2/authorize");
      url.search = new URLSearchParams({ ...fields, response_type: "poll_token" }).toString();
      window.open(url.href, "_blank", "noopener,noreferrer");
      this.report("Waiting for pCloud approval. Return to Obsidian after allowing access.");
      const { hostname, token } = await Promise.any([
        pollRegion("api.pcloud.com", "1", fields, polls.signal),
        pollRegion("eapi.pcloud.com", "2", fields, polls.signal),
      ]);
      polls.abort();
      if (this.request !== request) return;
      if (Date.now() >= expiresAt) {
        this.report("Poll expired. Start a fresh test.");
        return;
      }
      const region = hostname === "api.pcloud.com" ? "US" : "EU";
      stage = region + " poll_token received. Read-only userinfo";
      await post(hostname, "userinfo", { access_token: token }, request.signal);
      if (this.request !== request || request.signal.aborted) return;
      if (!checkSample) {
        this.report(region + " poll_token: read-only userinfo succeeded.");
        return;
      }
      stage = region + " userinfo succeeded. Checking /sample.png";
      const { metadata } = await post(hostname, "stat", {
        access_token: token, path: "/sample.png",
      }, request.signal);
      if (this.request !== request || request.signal.aborted) return;
      if (metadata?.name !== "sample.png" || metadata.isfolder !== false ||
          !Number.isSafeInteger(metadata.size) || metadata.size < 0) {
        this.report(region + " /sample.png: unexpected file metadata.");
        return;
      }
      this.report(region + " /sample.png found (" + metadata.size + " bytes).");
    } catch (error) {
      if (this.request !== request) return;
      if (request.signal.aborted || Date.now() >= expiresAt) {
        this.report("Poll expired. Start a fresh test.");
      } else if (error instanceof AggregateError) {
        const details = error.errors.map(item => item instanceof ApiError ? item.message : "Local error.");
        this.report("poll_token failed. US " + details[0] + " EU " + details[1]);
      } else {
        this.report(stage + ": " + (error instanceof ApiError ? error.message : "Local error."));
      }
    } finally {
      polls.abort();
      window.clearTimeout(timer);
      if (this.request === request) this.request = null;
    }
  }

  onunload() {
    this.modal?.close();
    this.clearSession();
    this.request?.abort();
    this.request = null;
  }

  report(message) {
    this.status = message;
    new Notice(message, 12000);
  }

  begin(attempt) {
    if (this.request) {
      this.report("An API check is still running. Wait for it or cancel the test.");
      return false;
    }
    this.clearSession();
    this.pending = { ...attempt, expiresAt: Date.now() + SESSION_MS };
    this.expired = false;
    this.timer = window.setTimeout(() => this.expire(), SESSION_MS);
    this.report("Waiting for the browser callback for up to five minutes.");
    return true;
  }

  clearSession() {
    window.clearTimeout(this.timer);
    this.pending = null;
  }

  expire() {
    this.clearSession();
    this.expired = true;
    this.report("Test expired. Start a fresh attempt.");
  }

  cancel(message) {
    this.modal?.close();
    this.clearSession();
    this.expired = false;
    this.request?.abort();
    this.request = null;
    this.report(message);
  }

  checkKeychain() {
    const storage = this.app.secretStorage;
    if (typeof storage?.getSecret !== "function") {
      this.report("SecretStorage is unavailable.");
      return;
    }
    try {
      const value = storage.getSecret("clearsync-oauth-poc-check");
      this.report(value === "clearsync-test-only"
        ? "Read the expected test value from SecretStorage."
        : "Expected test value is missing from SecretStorage.");
    } catch {
      this.report("SecretStorage could not read the test value.");
    }
  }

  async handleCallback(params) {
    if (params.query_probe === "1" || params.fragment_probe === "1") {
      const query = params.query_probe === "1" ? "present" : "absent";
      const fragment = params.fragment_probe === "1" ? "present" : "absent";
      this.report("Marker probe — query " + query + ", fragment " + fragment + ".");
      return;
    }
    const session = this.pending;
    if (!session) {
      this.report(this.expired ? "Rejected callback: test expired." : "Rejected callback: no active test in this vault.");
      return;
    }
    if (Date.now() >= session.expiresAt) {
      this.expire();
      return;
    }
    if (params.state !== session.state) {
      this.report(params.state
        ? "Rejected callback: state mismatch."
        : "Rejected callback: state missing. The callback parameters may have been dropped.");
      return;
    }

    this.clearSession();
    if (params.error) {
      this.report(params.error === "access_denied" ? "The user denied access." : "pCloud returned an authorization error.");
      return;
    }
    const region = regionFor(params);
    if (!region) {
      this.report("Rejected callback: unsupported or inconsistent pCloud region.");
      return;
    }
    const implicit = session.mode === "token";
    if (implicit ? !params.access_token || params.token_type !== "bearer" || params.code
      : !params.code || params.access_token) {
      this.report("Rejected callback: expected OAuth credential missing or inconsistent.");
      return;
    }

    const request = new AbortController();
    this.request = request;
    const timer = window.setTimeout(() => request.abort(), REQUEST_MS);
    let stage = "Token exchange";
    try {
      let token = params.access_token;
      if (!implicit) {
        const fields = {
          client_id: session.clientId,
          code: params.code,
          redirect_uri: REDIRECT_URI,
          grant_type: "authorization_code",
        };
        if (session.clientSecret) fields.client_secret = session.clientSecret;
        if (session.mode === "correct") fields.code_verifier = session.verifier;
        if (session.mode === "wrong") fields.code_verifier = randomValue();
        const result = await post(params.hostname, "oauth2_token", fields, request.signal);
        if (this.request !== request) return;
        token = result.access_token;
        if (typeof token !== "string" || !token) {
          this.report(region + " token response did not contain an access token.");
          return;
        }
      }

      if (this.request !== request) return;
      stage = implicit ? "Read-only userinfo" : "Token exchange succeeded. Read-only userinfo";
      await post(params.hostname, "userinfo", { access_token: token }, request.signal);
      if (this.request === request) this.report(region + " " + MODES[session.mode] + ": read-only userinfo succeeded.");
    } catch (error) {
      const diagnostic = error instanceof ApiError ? error.message : "Unexpected local error.";
      if (this.request === request) this.report(region + " " + stage + ": " + diagnostic);
    } finally {
      window.clearTimeout(timer);
      if (this.request === request) this.request = null;
    }
  }
};
