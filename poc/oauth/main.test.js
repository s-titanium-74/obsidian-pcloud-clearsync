const assert = require("node:assert/strict");
const { readFileSync } = require("node:fs");
const { join } = require("node:path");
const { test } = require("node:test");
const { runInNewContext } = require("node:vm");

const source = readFileSync(join(__dirname, "main.js"), "utf8");
const callback = { state: "matching-fixture", code: "synthetic-code", hostname: "api.pcloud.com", locationid: "1" };

function setup(replies = [], requestUrl) {
  const requests = [];
  const opened = [];
  const module = { exports: {} };
  let now = 0;
  class Plugin {
    registerObsidianProtocolHandler(action, handler) {
      assert.equal(action, "pcloud-clearsync-auth");
      this.callback = handler;
    }
    addCommand() {}
  }
  const challengeFor = runInNewContext(source + "\nchallengeFor;", {
    module,
    require: name => {
      assert.equal(name, "obsidian");
      return { Plugin, Modal: class {}, Notice: class {}, requestUrl };
    },
    window: { setTimeout() {}, clearTimeout() {}, open(url) { opened.push(new URL(url)); } },
    URL,
    Date: { now: () => now },
    crypto,
    TextEncoder,
    btoa,
    AbortController,
    URLSearchParams,
    fetch: async (url, options) => {
      requests.push({ url, options });
      assert.ok(replies.length, "Unexpected network request");
      const reply = replies.shift();
      if (reply instanceof Error) throw reply;
      return { ok: true, status: 200, json: async () => reply };
    },
  });
  const plugin = new module.exports();
  plugin.onload();

  return {
    plugin,
    requests,
    opened,
    challengeFor,
    advance: milliseconds => { now += milliseconds; },
    start(mode = "correct", clientSecret = "") {
      assert.equal(plugin.begin({
        mode, clientSecret, state: callback.state, verifier: "a".repeat(64), clientId: "synthetic-key",
      }), true);
    },
  };
}

test("network check compares credential-free requests and suppresses raw errors", async () => {
  const native = [];
  const { plugin, requests, opened } = setup(
    [new Error("private network details"), { result: 1128 }],
    async options => {
      native.push(options);
      return { json: { result: 1128 } };
    },
  );
  await plugin.checkNetwork();
  assert.equal(plugin.status, "US web failed\nUS native OK\nEU web OK\nEU native OK");
  assert.equal(plugin.request, null);
  assert.equal(opened.length, 0);
  assert.equal(native.length, 2);
  assert.equal(requests.length, 2);
  for (const options of [...native, ...requests.map(item => item.options)]) {
    assert.equal(options.body, "grant_type=authorization_code");
  }
});

test("cancelling a network check suppresses late results", async () => {
  const { plugin } = setup([{ result: 1128 }, { result: 1128 }], () => new Promise(() => {}));
  const check = plugin.checkNetwork();
  plugin.cancel("Cancelled.");
  await check;
  assert.equal(plugin.status, "Cancelled.");
});

test("generates the RFC 7636 S256 challenge from the verifier", async () => {
  const { challengeFor } = setup();
  assert.equal(
    await challengeFor("dBjftJeZ4CVP-mB92K27uhbUJU1p1r_wW1gFWFOEjXk"),
    "E9Melhoa2OwvFrEMTJguCHaoeK1t8URWbuGJSstw-cM",
  );
});

test("rejects unsolicited, mismatched, expired, cancelled and cross-vault callbacks", async () => {
  const first = setup();
  const other = setup();
  await first.plugin.callback(callback);
  assert.match(first.plugin.status, /no active test/);

  first.start();
  await other.plugin.callback(callback);
  assert.match(other.plugin.status, /no active test/);
  await first.plugin.callback({ ...callback, state: "unrelated" });
  assert.match(first.plugin.status, /state mismatch/);
  await first.plugin.callback({ ...callback, state: undefined });
  assert.match(first.plugin.status, /state missing/);

  first.advance(5 * 60 * 1000);
  await first.plugin.callback(callback);
  assert.match(first.plugin.status, /expired/);
  first.start();
  first.plugin.cancel("Test cancelled.");
  await first.plugin.callback(callback);
  assert.match(first.plugin.status, /no active test/);
  assert.equal(first.requests.length + other.requests.length, 0);
});

test("rejects unexpected or inconsistent hosts and consumes matching callbacks once", async () => {
  const invalid = [
    { hostname: "api.pcloud.com.example.invalid" },
    { hostname: "https://api.pcloud.com" },
    { hostname: "API.PCLOUD.COM" },
    { hostname: "api.pcloud.com:443" },
    { locationid: "2" },
  ];
  const { plugin, start, requests } = setup();
  for (const change of invalid) {
    start();
    await plugin.callback({ ...callback, ...change });
    assert.match(plugin.status, /unsupported or inconsistent/);
    await plugin.callback(callback);
    assert.match(plugin.status, /no active test/);
  }
  assert.equal(requests.length, 0);
});

test("sends correct, wrong or omitted verifier independently and confines credentials to POST bodies", async () => {
  for (const mode of ["correct", "wrong", "omitted", "baseline"]) {
    const { plugin, start, requests } = setup([{ result: 0, access_token: "synthetic-token" }, { result: 0 }]);
    start(mode, mode === "baseline" ? "synthetic-secret" : "");
    await plugin.callback(callback);

    assert.match(plugin.status, /US .*userinfo succeeded/);
    assert.deepEqual(requests.map(request => request.url), [
      "https://api.pcloud.com/oauth2_token", "https://api.pcloud.com/userinfo",
    ]);
    for (const { options } of requests) {
      assert.equal(options.method, "POST");
      assert.equal(options.redirect, "error");
      assert.equal(options.credentials, "omit");
    }
    const token = requests[0].options.body;
    assert.equal(token.get("code"), callback.code);
    assert.equal(token.get("client_secret"), mode === "baseline" ? "synthetic-secret" : null);
    if (mode === "correct") assert.equal(token.get("code_verifier"), "a".repeat(64));
    else if (mode === "wrong") {
      assert.match(token.get("code_verifier"), /^[0-9a-f]{64}$/);
      assert.notEqual(token.get("code_verifier"), "a".repeat(64));
    } else assert.equal(token.get("code_verifier"), null);
    assert.equal(requests[1].options.body.get("access_token"), "synthetic-token");

    await plugin.callback(callback);
    assert.match(plugin.status, /no active test/);
    assert.equal(requests.length, 2);
  }
});

test("checks an implicit token only on its regional host and ignores synthetic marker probes", async () => {
  const { plugin, start, requests } = setup([{ result: 0 }]);
  start("token");
  await plugin.callback({ query_probe: "1", fragment_probe: "1" });
  assert.match(plugin.status, /query present, fragment present/);
  assert.equal(requests.length, 0);

  await plugin.callback({
    state: callback.state, access_token: "synthetic-token", token_type: "bearer", hostname: "eapi.pcloud.com", locationid: "2",
  });
  assert.match(plugin.status, /EU .*userinfo succeeded/);
  assert.deepEqual(requests.map(request => request.url), ["https://eapi.pcloud.com/userinfo"]);
});

test("records denial, distinguishes exchange success from API failure and redacts response details", async () => {
  const { plugin, start, requests } = setup([
    { result: 0, access_token: "synthetic-token" },
    { result: 2094, error: "synthetic-private-value" },
    new Error("synthetic-network-details"),
  ]);
  start();
  await plugin.callback({ state: callback.state, error: "access_denied" });
  assert.match(plugin.status, /denied access/);
  assert.equal(requests.length, 0);

  start();
  await plugin.callback(callback);
  assert.match(plugin.status, /Token exchange succeeded.*pCloud result 2094/);
  assert.doesNotMatch(plugin.status, /synthetic/);

  start();
  await plugin.callback(callback);
  assert.match(plugin.status, /Token exchange.*Transport failed/);
  assert.doesNotMatch(plugin.status, /synthetic/);
});

test("reads only the synthetic SecretStorage entry and reports missing support", () => {
  const { plugin } = setup();
  plugin.app = {};
  plugin.checkKeychain();
  assert.match(plugin.status, /unavailable/);

  plugin.app.secretStorage = { getSecret: key => {
    assert.equal(key, "clearsync-oauth-poc-check");
    return "clearsync-test-only";
  } };
  plugin.checkKeychain();
  assert.match(plugin.status, /Read the expected test value/);
});

test("poll_token uses a fresh ID, no secret or redirect, and only checks the winning host", async () => {
  const failure = { result: 1234, error: "synthetic-private-value" };
  const success = { result: 0, access_token: "synthetic-token", locationid: 2 };
  const { plugin, requests, opened } = setup([failure, success, { result: 0 }, failure, failure]);
  await plugin.poll("test-key");
  assert.match(plugin.status, /EU poll_token: read-only userinfo succeeded/);
  const url = opened[0];
  assert.equal(url.origin + url.pathname, "https://my.pcloud.com/oauth2/authorize");
  const id = url.searchParams.get("request_id");
  assert.match(id, /^[a-f0-9]{40}$/);
  assert.deepEqual(Object.fromEntries(url.searchParams), {
    client_id: "test-key", request_id: id, response_type: "poll_token",
  });
  assert.deepEqual(requests.map(item => item.url), [
    "https://api.pcloud.com/oauth2_token", "https://eapi.pcloud.com/oauth2_token", "https://eapi.pcloud.com/userinfo",
  ]);
  for (const { options } of requests.slice(0, 2)) {
    assert.deepEqual(Object.fromEntries(options.body), { client_id: "test-key", request_id: id });
    assert.equal(options.signal.aborted, true);
  }
  assert.equal(requests[2].options.body.get("access_token"), "synthetic-token");
  await plugin.poll("test-key");
  assert.notEqual(opened[1].searchParams.get("request_id"), id);
  assert.match(plugin.status, /poll_token failed.*1234/);
  assert.doesNotMatch(plugin.status, /synthetic/);
});

test("poll_token rejects missing tokens and mismatched regions", async () => {
  const { plugin, requests } = setup([{ result: 0 }, { result: 0, locationid: 1, access_token: "synthetic" }]);
  await plugin.poll("test-key");
  assert.equal(requests.length, 2);
  assert.match(plugin.status, /Missing access token.*Inconsistent token region/);
});

test("poll_token ignores late responses after cancellation, expiry or unload", async () => {
  for (const action of ["cancel", "expire", "unload"]) {
    const { plugin, advance, requests, opened } = setup([{ result: 0, access_token: "synthetic" }, { result: 1 }]);
    const pending = plugin.poll("test-key");
    await plugin.poll("duplicate");
    assert.equal(opened.length, 1);
    if (action === "cancel") plugin.cancel("Test cancelled.");
    if (action === "expire") advance(300000);
    if (action === "unload") plugin.onunload();
    await pending;
    assert.equal(requests.length, 2);
    assert.equal(plugin.request, null);
    if (action === "expire") assert.match(plugin.status, /expired/);
    if (action === "cancel") assert.match(plugin.status, /cancelled/);
  }
});

test("optional sample check reads only metadata from the authenticated host", async () => {
  const { plugin, requests } = setup([
    { result: 1 }, { result: 0, access_token: "synthetic", locationid: 2 }, { result: 0 },
    { result: 0, metadata: { name: "sample.png", isfolder: false, size: 1910 } },
  ]);
  await plugin.poll("test-key", true);
  assert.equal(plugin.status, "EU /sample.png found (1910 bytes).");
  assert.equal(requests.length, 4);
  assert.equal(requests[3].url, "https://eapi.pcloud.com/stat");
  assert.deepEqual(Object.fromEntries(requests[3].options.body), { access_token: "synthetic", path: "/sample.png" });
});

test("sample check distinguishes denied access and unexpected metadata from success", async () => {
  for (const reply of [{ result: 2003 }, { result: 0, metadata: { name: "sample.png", isfolder: true, size: 0 } }]) {
    const { plugin } = setup([{ result: 0, access_token: "synthetic" }, { result: 1 }, { result: 0 }, reply]);
    await plugin.poll("test-key", true);
    assert.match(plugin.status, reply.result ? /pCloud result 2003/ : /unexpected file metadata/);
  }
});
