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

function fixture(isDesktop = true, isDesktopApp = isDesktop) {
  const notices = [];
  const imports = [];
  const buttons = new Map();
  let secret = "";
  let modal;
  const element = () => ({
    children: [],
    settings: new Map(),
    empty() { this.text = ""; this.children = []; this.settings.clear(); buttons.clear(); },
    createEl(tag, options) {
      const child = Object.assign(element(), {tag, text: options?.text});
      this.children.push(child);
      return child;
    },
    setText(text) { this.text = text; },
    setAttribute(key, value) { this[key] = value; },
    addClass(...classes) { this.classes = classes; },
    append(...children) { this.children.push(...children); },
    createSpan(options) { return this.createEl("span", options); },
    createDiv() { return this.createEl("div"); },
    contains(target) { return this === target || this.children.some(child => child.contains(target)); },
    addEventListener(type, callback) { this[type] = callback; },
    removeEventListener(type) { delete this[type]; },
  });
  class Plugin {
    app = { vault: {getName: () => "Fixture", configDir: ".obsidian", adapter: {stat: async () => null, exists: async () => false, list: async () => ({files: [], folders: []})}},
      secretStorage: {
      getSecret: () => secret, setSecret: (_, value) => { secret = value; },
    }, workspace: {onLayoutReady() {}}, loadLocalStorage() { return null; }, saveLocalStorage() {} };
    addStatusBarItem() { return element(); }
    addRibbonIcon(icon, title, click) { return this.ribbon = Object.assign(element(), {icon, title, click}); }
    commands = {};
    saved = null;
    loadData() { return this.saved; }
    saveData(data) { this.saved = data; }
    addSettingTab(tab) { this.tab = tab; }
    addCommand(command) { this.commands[command.id] = command.callback; }
  }
  class Setting {
    constructor(container) { this.container = container; }
    setName(name) { this.name = name; this.container.settings.set(name, this); return this; }
    setDesc(description) { this.description = description; return this; }
    setHeading() { this.heading = true; return this; }
    addButton(make) { make(this); return this; }
    addDropdown(make) { make(this); return this; }
    addToggle(make) { make(this); return this; }
    addText(make) { make(this); return this; }
    addOptions() { return this; }
    setValue(value) { this.value = value; return this; }
    onChange(callback) { this.change = callback; return this; }
    descEl = element();
    buttonEl = element();
    inputEl = element();
    selectEl = element();
    toggleEl = element();
    setButtonText(label) { this.label = label; return this; }
    setDisabled() { return this; }
    setCta() { return this; }
    onClick(callback) { this.click = callback; buttons.set(this.label, callback); return this; }
  }
  class Modal {
    titleEl = element();
    contentEl = element();
    setTitle() {}
    open() { modal = this; this.onOpen(); }
    close() { this.onClose(); }
  }
  class Notice {
    containerEl = element();
    constructor(message, duration) { this.message = message; this.duration = duration; notices.push(this); }
    setMessage(message) { this.message = message; return this; }
    hide() { this.hidden = true; }
  }
  const module = { exports: {} };
  const context = {
    activeDocument: {createDocumentFragment: element, createElement: element},
    module, AbortController, URLSearchParams, FormData, window: {setTimeout, clearTimeout, setInterval, clearInterval},
    require(name) {
      imports.push(name);
      assert.equal(name, "obsidian");
      return { Plugin, Notice, Modal, Setting, Platform: {isDesktop, isDesktopApp},
        getIcon: () => true, setIcon: (el, icon) => { el.icon = icon; }, PluginSettingTab: class { containerEl = element(); } };
    },
  };
  runInNewContext(source, context);
  const plugin = new module.exports.default();
  return {plugin, notices, buttons, context, imports, modal: () => modal};
}

test("status, settings, cancellation and stale callbacks survive unload and reload", async () => {
  const {plugin, notices} = fixture();
  await plugin.onload();
  plugin.tab.display();
  assert.deepEqual(Object.keys(plugin.commands).sort(), ["cancel", "clear-scan-cache", "history", "show-status", "sync"]);
  const callback = plugin.commands["show-status"];
  callback();
  assert.match(notices[0].message, /Disconnected from pCloud/);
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
  const {plugin, buttons, context, modal} = fixture();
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
  modal().contentEl.children.flatMap(el => el.children).find(item => item.text === "Choose another folder").onclick();
  await tick();
  for (let i = 0; i < 2; i++) {
    const list = modal().contentEl.children.find(el => el.children.some(item => item.tag === "button" && !item.text));
    list.children[0].onclick();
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

test("settings group controls, hide inactive timing and policy, and validate numeric values", async () => {
  const {plugin} = fixture();
  await plugin.onload();
  plugin.tab.display();
  const settings = plugin.tab.containerEl.settings;
  assert.deepEqual([...settings.values()].filter(setting => setting.heading).map(setting => setting.name),
    ["Connection", "Sync", "Automatic timing", "Backups and recovery", "Safety", "Advanced"]);
  assert.equal(settings.has("Automatic conflict policy"), false);
  assert.equal(settings.has("File change delay (seconds)"), false);
  assert.equal(settings.has("Sync interval (minutes)"), false);
  assert.equal(settings.has("Minimum automatic sync interval (seconds)"), false);
  await plugin.update({mode: "auto", delay: 30, interval: 15});
  assert.equal(settings.has("Automatic conflict policy"), true);
  assert.equal(settings.get("File change delay (seconds)").value, "30");
  assert.equal(settings.get("Sync interval (minutes)").value, "15");
  assert.equal(settings.get("Minimum automatic sync interval (seconds)").value, "60");
  const threshold = settings.get("Deletion threshold (files)");
  threshold.change("0");
  threshold.click();
  assert.match(threshold.description, /Enter a whole number/);
  assert.equal(plugin.prefs.deleteLimit, 5);
  const diagnostics = plugin.tab.containerEl.children.find(child =>
    child.tag === "details" && child.children[0].text === "Diagnostics");
  assert.ok(diagnostics.children.find(child => child.tag === "pre"));
  plugin.onunload();
});

test("a failed save keeps settings visible during the write and restores the saved value", async () => {
  const {plugin, notices} = fixture();
  await plugin.onload();
  plugin.tab.display();
  const settings = plugin.tab.containerEl.settings;
  const toggle = settings.get("Debug mode");
  const pending = Promise.withResolvers();
  plugin.saveData = () => pending.promise;
  const done = plugin.update({debug: true});
  assert.equal(settings.get("Debug mode"), toggle);
  pending.reject(new Error("offline"));
  await done;
  assert.equal(settings.get("Debug mode").value, false);
  assert.match(notices.at(-1).message, /Could not save/);
  plugin.onunload();
});

test("mobile ribbon exposes observed pending state and a status command without triggering sync", async () => {
  const {plugin, notices} = fixture(false);
  const callbacks = new Map();
  plugin.app.workspace.onLayoutReady = fn => fn();
  plugin.app.vault = {
    configDir: ".obsidian", adapter: {stat: async () => null, exists: async () => false, list: async () => ({files: [], folders: []})},
    on: (event, fn) => { callbacks.set(event, fn); return event; },
    offref: event => callbacks.delete(event),
  };
  await plugin.onload();
  const appKey = plugin.auth.appKey;
  plugin.app.secretStorage.setSecret("", JSON.stringify({
    appKey, session: { account: "12", region: "US", token: "private-fixture" },
  }));
  plugin.prefs.roots[appKey + ":US-12"] = {id: 1, path: "/test"};
  plugin.prefs.setupComplete[appKey + ":US-12-1"] = true;
  callbacks.get("modify")({path:"note.md"});
  assert.equal(plugin.ribbon.icon,"cloud-alert");
  assert.match(plugin.ribbon["aria-label"],/Pending/);
  plugin.ribbon.click();
  assert.match(notices[0].message,/Pending/);
  assert.doesNotMatch(notices[0].message,/private-fixture|note.md/);
  assert.equal(plugin.busy,"");
  plugin.onunload();
  assert.equal(callbacks.size,0);
});

test("migrate timing and safety settings without disabling large-change protection", async () => {
  const {plugin} = fixture();
  plugin.saved = { minimum: -10, deleteLimit:0, changeLimit:1.1, days:25, mode:"manual" };
  await plugin.onload();
  assert.equal(plugin.prefs.minimum,60);
  assert.equal(plugin.prefs.changeLimit,20);
  assert.equal(plugin.prefs.deleteLimit,5);
  await plugin.update({minimum:0,changeLimit:12,deleteLimit:2});
  plugin.onunload();
  await plugin.onload();
  assert.equal(plugin.prefs.minimum,0);
  assert.equal(plugin.prefs.changeLimit,12);
  assert.equal(plugin.prefs.deleteLimit,2);
  assert.equal(plugin.prefs.mode,"manual");
  assert.equal(plugin.prefs.days,25);
  plugin.onunload();
});

test("scan caches are reused only within the active account, region and folder", async () => {
  const {plugin, context} = fixture();
  await plugin.onload();
  Object.assign(context, {TextEncoder, crypto});
  plugin.app.vault = {configDir: ".obsidian", adapter: {
    exists: async path => !path.endsWith("pcloud-clearsync-replacement.json"), list: async () => ({files: [], folders: []}),
    stat: async path => path.endsWith("pcloud-clearsync-replacement.json") ? null : {type: "folder"},
  }};
  const storage = new Map();
  const slot = "pcloud-clearsync-scans";
  plugin.app.loadLocalStorage = key => storage.get(key);
  plugin.app.saveLocalStorage = (key, data) => data === null ? storage.delete(key) : storage.set(key, data);
  let listings = 0;
  context.fetch = async (_, request) => {
    listings++;
    const folderid = Number(request.body.get("folderid"));
    return Response.json({result: 0, metadata: {folderid, isfolder: true, contents: []}});
  };
  plugin.prefs.mode = "manual";
  async function scan(account, region, id) {
    plugin.auth.session = () => ({account, region, token: "fixture-secret"});
    plugin.root = () => ({id, path: "/"});
    const before = listings;
    await plugin.runSync("Startup");
    assert.equal(listings, before + 1);
    return plugin.scans;
  }
  // Automatic runs save at the end, including when nothing changed.
  plugin.prefs.mode = "semi";
  plugin.prefs.setupComplete = new Proxy({}, {get: () => true});
  await scan("3", "EU", 1);
  assert.ok(storage.has(slot));
  await plugin.commands["clear-scan-cache"]();
  plugin.prefs.mode = "manual";
  const first = await scan("1", "EU", 1);
  assert.equal(await scan("1", "EU", 1), first);
  assert.ok(storage.has(slot));
  await plugin.commands["clear-scan-cache"]();
  assert.equal(storage.has(slot), false);
  assert.equal(plugin.scans, undefined);
  assert.notEqual(await scan("1", "EU", 1), first);
  const second = await scan("2", "EU", 1);
  const third = await scan("2", "US", 1);
  const fourth = await scan("2", "US", 2);
  for (const side of ["local", "remote"]) {
    assert.equal(new Set([first, second, third, fourth].map(pair => pair[side])).size, 4);
  }
  assert.ok(storage.has(slot));
  await plugin.disconnect();
  assert.equal(storage.has(slot), false);
  await scan("2", "US", 2);
  plugin.onunload();
  assert.equal(plugin.scans, undefined);
  assert.ok(storage.has(slot));
});

test("scheduled alerts and desktop status open fresh manual reviews even in automatic mode", async t => {
  const {plugin, notices, context, modal} = fixture();
  await plugin.onload();
  t.after(() => plugin.onunload());
  Object.assign(context, {TextEncoder, crypto});
  const token = "test-private-token";
  const name = "confidential-file.md";
  let changed = true, fail = false, listings = 0, writes = 0;
  plugin.app.vault = {configDir: ".obsidian", adapter: {
    exists: async path => !path.endsWith("pcloud-clearsync-replacement.json"),
    list: async dir => ({files: dir || !changed ? [] : [name], folders: []}),
    stat: async path => path.endsWith("pcloud-clearsync-replacement.json") ? null : path === name ? {type: "file", size: 1, mtime: 1} : {type: "folder"},
    readBinary: async () => new Uint8Array([65]).buffer,
    write: async () => { writes++; },
  }};
  context.fetch = async (href, request) => {
    if (!href.endsWith("/listfolder")) writes++;
    listings++;
    if (fail) throw Error(token);
    return Response.json({result: 0, metadata: {folderid: 7, isfolder: true, contents: []}});
  };
  plugin.auth.session = () => ({account: "12345678", region: "EU", token});
  plugin.root = () => ({id: 7, path: "/private-root"});
  await plugin.update({mode: "auto", policy: "local", debug: true, debugNotices: false});
  assert.equal(plugin.setupStep(), 3);
  await plugin.runSync("Startup");
  const alert = notices.find(n => n.duration === 0);
  assert.ok(alert);
  assert.equal(modal(), undefined);
  assert.match(plugin.indicator.text, /Pending.*↑ 1/);
  assert.match(plugin.debugText(), /Cache hits/);
  assert.doesNotMatch(plugin.debugText(), /confidential|private|12345678/);
  await plugin.update({mode: "auto", policy: "local"});
  const open = () => alert.containerEl.click({target:alert.containerEl, preventDefault(){}, stopImmediatePropagation(){}});
  const waitFor = async check => {
    for (let i=0; i<100 && !check(); i++) await new Promise(resolve => setTimeout(resolve, 2));
    assert.ok(check());
  };
  for (const click of [open, plugin.indicator.click]) {
    const before = listings;
    const previous = modal();
    click();
    await waitFor(() => modal() && modal() !== previous && modal().titleEl.text === "Review sync plan");
    assert.equal(listings, before + 1);
    assert.equal(writes, 0);
    assert.equal(plugin.prefs.mode, "auto");
    modal().close();
    await waitFor(() => !plugin.busy);
  }
  assert.ok(alert.hidden);
  assert.equal(plugin.setupStep(), 3);
  fail = true;
  await plugin.runSync("Startup");
  const failure = notices.at(-1);
  assert.match(failure.message.children[0].textContent, /Sync failed/);
  assert.match(plugin.debugText(), /Startup · Sync failed · \d+ ms · pCloud transport or response failed/);
  fail = false;
  const reviewed = plugin.sync();
  const apply = () => modal().contentEl.children.find(node => node.text === "Apply plan");
  await waitFor(apply);
  fail = true;
  apply().onclick();
  await waitFor(() => plugin.debugText().includes("Sync failed · After review · pCloud transport or response failed"));
  modal().close();
  await reviewed;
  assert.doesNotMatch(plugin.debugText(), /private-token|confidential|private-root|12345678/);
  fail = changed = false;
  await plugin.update({mode:"manual"});
  await plugin.runSync("Startup");
  assert.ok(failure.hidden);
  assert.equal(plugin.setupStep(), 3, "scheduled empty scans cannot finish setup");
  const first = plugin.sync();
  await waitFor(() => modal().contentEl.children.some(node => node.text?.includes("Setup complete")));
  modal().close();
  await first;
  assert.equal(plugin.setupStep(), null);
  assert.equal(plugin.syncState(), "Up to date");
  await plugin.update({debug:false});
  assert.equal(plugin.debugText(), "");
});

test("startup recovery precedes layout and blocks automatic triggers even without pCloud", async t => {
  const {plugin, notices} = fixture(false);
  t.after(() => plugin.onunload());
  const events = [];
  plugin.saved = {startup: true};
  plugin.app.workspace.onLayoutReady = () => events.push("layout");
  const blocked = async () => { events.push("storage"); throw Error("private path"); };
  plugin.app.vault.adapter = {stat: blocked, exists: blocked, list: blocked};
  await plugin.onload();
  assert.equal(events[0], "storage");
  assert.equal(plugin.stopTriggers, undefined);
  assert.match(plugin.syncState(), /recovery blocked/i);
  assert.match(notices[0].message, /recovery blocked/i);
  assert.doesNotMatch(notices[0].message, /private path/);
  plugin.app.vault.adapter = {stat: async () => null, exists: async () => false, list: async () => ({files: [], folders: []})};
  await plugin.sync();
  assert.equal(plugin.syncState(), "Connect to pCloud");
  assert.equal(typeof plugin.stopTriggers, "function");
});

for (const desktopUI of [true, false]) {
  test("mobile runtime loads the built plugin and scans twice without Node, desktop UI " + desktopUI, async t => {
    const {plugin, context, imports} = fixture(desktopUI, false);
    t.after(() => plugin.onunload());
    Object.assign(context, {TextEncoder, crypto});
    let reads = 0, listings = 0, nativeCalls = 0;
    plugin.app.vault.adapter = {
      getBasePath() { nativeCalls++; throw Error("Native access unavailable"); },
      exists: async () => false,
      list: async dir => ({files: dir ? [] : ["note.md"], folders: []}),
      stat: async path => path === "" ? {type: "folder"} :
        path === "note.md" ? {type: "file", size: 1, mtime: 1000} : null,
      readBinary: async () => new Uint8Array([++reads]).buffer,
    };
    context.fetch = async () => {
      listings++;
      return Response.json({result: 0, metadata: {folderid: 7, isfolder: true, contents: []}});
    };
    await plugin.onload();
    assert.equal(plugin.recoveryBlocked, false);
    assert.equal(!!plugin.ribbon, !desktopUI);
    plugin.auth.session = () => ({account: "42", region: "EU", token: "fixture"});
    plugin.root = () => ({id: 7, path: "/"});
    plugin.prefs.mode = "manual";
    for (let i = 1; i <= 2; i++) {
      await plugin.runSync("Startup");
      assert.equal(listings, i);
      assert.equal(reads, i);
      assert.equal(plugin.scans.local.size, 0);
      assert.equal(nativeCalls, 0);
      assert.deepEqual([...new Set(imports)], ["obsidian"]);
    }
  });
}

for (const desktop of [true, false]) {
  test("setup routes status clicks, retries cancellation and preserves scoped progress on " +
    (desktop ? "desktop" : "mobile"), async t => {
    const {plugin, context, modal} = fixture(desktop);
    const tick = () => new Promise(resolve => setImmediate(resolve));
    await plugin.onload();
    t.after(() => plugin.onunload());
    const click = () => (desktop ? plugin.indicator : plugin.ribbon).click();
    const session = {account:"12", region:"EU", token:"test-token"};
    let connects = 0;
    plugin.auth.connect = async () => {
      connects++;
      plugin.app.secretStorage.setSecret("", JSON.stringify({appKey:plugin.auth.appKey, session}));
      return session;
    };
    const child = {name:"Fixture", folderid:8, parentfolderid:7, isfolder:true};
    context.fetch = async () => Response.json({result:0, metadata:{isfolder:true, folderid:7, contents:[child]}});
    const pick = label => modal().contentEl.children.flatMap(el => el.children).find(n => n.text === label).onclick();
    assert.equal(plugin.setupStep(), 1);
    click();
    await tick();
    assert.equal(connects, 1);
    assert.equal(plugin.setupStep(), 2);
    pick("Cancel");
    await tick();
    assert.equal(plugin.syncState(), "Choose a sync folder");
    click();
    await tick();
    await pick("Use existing folder");
    await tick();
    assert.equal(connects, 1);
    assert.equal(plugin.setupStep(), 3);
    assert.equal(plugin.syncState(), "Ready for first sync");
    const last = modal();
    await plugin.connect();
    assert.equal(modal(), last, "reauthorization keeps an existing destination");
    assert.equal(plugin.root(session).id, 8);
    const key = plugin.auth.appKey + ":EU-12";
    plugin.saved.setupComplete[key + "-8"] = true;
    plugin.onunload();
    await plugin.onload();
    assert.equal(plugin.setupStep(), null);
    plugin.prefs.roots[key] = {id:9, path:"/another"};
    assert.equal(plugin.setupStep(), 3);
    plugin.prefs.roots[key] = {id:8, path:"/renamed"};
    assert.equal(plugin.setupStep(), null);
    plugin.auth.session = () => ({...session, account:"13"});
    plugin.prefs.roots[plugin.auth.appKey + ":EU-13"] = {id:8, path:"/renamed"};
    assert.equal(plugin.setupStep(), 3);
  });
}
