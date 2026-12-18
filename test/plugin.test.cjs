const assert = require("node:assert/strict");
const { readFileSync } = require("node:fs");
const { join } = require("node:path");
const { test } = require("node:test");
const { runInNewContext } = require("node:vm");

const dist = join(__dirname, "../dist");
const source = readFileSync(join(dist, "main.js"), "utf8");

test("the build contains the mobile-compatible production manifest", () => {
  const manifest = JSON.parse(readFileSync(join(dist, "manifest.json"), "utf8"));
  const packageJson = require("../package.json");
  assert.equal(manifest.id, "pcloud-clearsync");
  assert.equal(manifest.version, packageJson.version);
  assert.equal(manifest.isDesktopOnly, false);
});

function fixture() {
  const notices = [];
  const buttons = new Map();
  let secret = "";
  let modal;
  const element = () => ({
    empty() { this.text = ""; buttons.clear(); },
    createEl(tag, options) { this.text = options?.text; return {setText() {}}; },
  });
  class Plugin {
    app = { secretStorage: {
      getSecret: () => secret, setSecret: (_, value) => { secret = value; },
    } };
    commands = {};
    saved = null;
    loadData() { return this.saved; }
    saveData(data) { this.saved = data; }
    addSettingTab(tab) { this.tab = tab; }
    addCommand(command) { this.commands[command.id] = command.callback; }
  }
  class Setting {
    setName() { return this; }
    setDesc() { return this; }
    addButton(make) { make(this); return this; }
    addDropdown() { return this; }
    addToggle() { return this; }
    addText() { return this; }
    setButtonText(label) { this.label = label; return this; }
    setDisabled() { return this; }
    setCta() { return this; }
    onClick(callback) { buttons.set(this.label, callback); return this; }
  }
  class Modal {
    contentEl = element();
    setTitle() {}
    open() { modal = this; this.onOpen(); }
    close() { this.onClose(); }
  }
  class Notice {
    constructor(message) { this.message = message; notices.push(this); }
    hide() { this.hidden = true; }
  }
  const module = { exports: {} };
  const context = {
    module, AbortController, URLSearchParams, FormData, setTimeout, clearTimeout,
    require(name) {
      assert.equal(name, "obsidian");
      return { Plugin, Notice, Modal, Setting, PluginSettingTab: class { containerEl = element(); } };
    },
  };
  runInNewContext(source, context);
  const plugin = new module.exports.default();
  return {plugin, notices, buttons, context, modal: () => modal};
}

test("status, settings, cancellation and stale callbacks survive unload and reload", async () => {
  const {plugin, notices} = fixture();
  await plugin.onload();
  plugin.tab.display();
  assert.deepEqual(Object.keys(plugin.commands).sort(), ["cancel", "history", "show-status", "sync"]);
  const callback = plugin.commands["show-status"];
  callback();
  assert.equal(notices[0].message, plugin.tab.containerEl.text);
  callback();
  assert.equal(notices[0].hidden, true);
  plugin.onunload();
  assert.equal(notices[1].hidden, true);
  await plugin.onload();
  callback();
  assert.equal(notices.length, 2);
  plugin.commands["show-status"]();
  assert.equal(notices.length, 3);
  plugin.onunload();
  assert.equal(notices[2].hidden, true);
});

test("folder picker follows nested IDs, scopes settings and excludes credentials", async () => {
  const {plugin, buttons, context} = fixture();
  const tick = () => new Promise(resolve => setImmediate(resolve));
  const login = region => plugin.app.secretStorage.setSecret("", JSON.stringify({
    appKey: plugin.auth.appKey, session: {account: "12", region, token: "fixture-secret"},
  }));
  await plugin.onload();
  login("EU");
  plugin.tab.display();
  context.fetch = async (_, request) => {
    const folderid = Number(request.body.get("folderid"));
    const contents = folderid < 2 ? [{
      parentfolderid: folderid, folderid: folderid + 1, isfolder: true, name: "dir" + folderid,
    }] : [];
    return Response.json({result: 0, metadata: {folderid, isfolder: true, contents}});
  };
  const done = plugin.choose();
  await tick();
  for (let i = 0; i < 2; i++) {
    buttons.get("Open")();
    await tick();
  }
  buttons.get("Use this folder")();
  await done;
  assert.equal(Object.values(plugin.saved.roots)[0].id, 2);
  assert.match(plugin.status(), /dir0\/dir1/);
  assert.doesNotMatch(JSON.stringify(plugin.saved), /fixture-secret/);
  login("US");
  assert.match(plugin.status(), /Choose an existing folder/);
  login("EU");
  assert.match(plugin.status(), /dir0\/dir1/);
  const cancelled = plugin.choose();
  plugin.onunload();
  await cancelled;
  assert.equal(Object.values(plugin.saved.roots)[0].id, 2);
});

test("credential errors never echo underlying exception text", async () => {
  const {plugin} = fixture();
  await plugin.onload();
  plugin.app.secretStorage.getSecret = () => { throw Error("private data"); };
  assert.doesNotMatch(plugin.status(), /private data/);
  assert.match(plugin.status(), /SecretStorage/);
});

test("new installs start semi-automatic, saved settings migrate to manual and preserve choices", async () => {
  const {plugin} = fixture();
  await plugin.onload();
  assert.equal(plugin.prefs.mode, "semi");
  assert.equal(plugin.prefs.policy, "ask");
  assert.equal(plugin.prefs.interval, 0);
  assert.equal(plugin.prefs.startup, false);
  plugin.onunload();
  plugin.saved = {days: 16, preferLocal:true, roots:{"app:US-12":{id:2,path:"/folder"}}};
  await plugin.onload();
  assert.equal(plugin.prefs.mode,"manual");
  assert.equal(plugin.prefs.days,16);
  assert.equal(plugin.prefs.preferLocal,true);
  assert.equal(plugin.prefs.roots["app:US-12"].id,2);
  await plugin.update({mode:"auto", policy:"oldest"});
  plugin.onunload();
  await plugin.onload();
  assert.equal(plugin.prefs.mode,"auto");
  assert.equal(plugin.prefs.policy,"oldest");
  assert.equal(plugin.prefs.days,16);
  plugin.onunload();
});
