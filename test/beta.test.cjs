const { test } = require("node:test");
const assert = require("node:assert/strict");
const { readFileSync } = require("node:fs");
const { join } = require("node:path");
const { runInNewContext } = require("node:vm");
const { Auth } = require("./load.cjs")("auth");

test("unsupported iOS stops before loading vault data or registering commands", async () => {
  const notices = [];
  const module = { exports: {} };
  const mock = {
    Platform: { isIosApp: true, isDesktopApp: false },
    Plugin: class {}, Modal: class {}, PluginSettingTab: class {},
    Notice: class { constructor(text) { notices.push(text); } hide() {} },
  };
  runInNewContext(readFileSync(join(__dirname, "../dist/main.js"), "utf8"), {
    module, require: name => { assert.equal(name, "obsidian"); return mock; },
    AbortController, window: {clearInterval, clearTimeout},
  });
  const plugin = new module.exports.default();
  await plugin.onload();
  assert.match(notices[0], /iOS.*disabled/);
  assert.equal(plugin.auth, undefined);
  plugin.onunload();
});

test("regional identity must be scalar and credential failures never echo response values", async t => {
  const oldFetch = global.fetch, oldWindow = global.window;
  t.after(() => { global.fetch = oldFetch; global.window = oldWindow; });
  global.window = { setTimeout, clearTimeout, open() {} };
  const secret = "fixture-sensitive-value";
  let writes = 0, identityChecks = 0;
  const storage = {getSecret: () => "", setSecret() { writes++; throw Error(secret); }};
  const auth = new Auth({secretStorage: storage}, "test-app");
  let malformed = true;
  global.fetch = async href => {
    const url = new URL(href);
    if (url.pathname === "/userinfo") {
      identityChecks++;
      return Response.json({result: 0, userid: 9});
    }
    if (url.hostname !== "api.pcloud.com") return Response.json({result: 2000, error: secret});
    return Response.json({result: 0, locationid: malformed ? [1] : "1", access_token: secret});
  };
  await assert.rejects(auth.connect(new AbortController().signal), error => {
    assert.doesNotMatch(error.message, /fixture-sensitive/);
    return /Inconsistent/.test(error.message);
  });
  assert.equal(identityChecks, 0);
  assert.equal(writes, 0);
  malformed = false;
  await assert.rejects(auth.connect(new AbortController().signal), /Could not save the pCloud credentials in SecretStorage\.$/);
  assert.equal(identityChecks, 1);
  assert.equal(writes, 1);
  assert.equal(auth.session(), null);
});
