const {test} = require("node:test");
const assert = require("node:assert/strict");
const load = require("./load.cjs");

test("debug settings expose independent opt-ins and safely display and copy the current log", async t => {
  const settings = new Map();
  const nodes = [];
  class Element {
    createEl(tag, options) {
      const node = Object.assign(new Element(), {tag, textContent: options?.text});
      nodes.push(node);
      return node;
    }
    empty() { settings.clear(); nodes.length = 0; }
    setAttribute() {}
    setText(text) { this.textContent = text; }
  }
  class Setting {
    descEl = new Element();
    toggleEl = new Element();
    selectEl = new Element();
    inputEl = new Element();
    buttonEl = new Element();
    setName(name) { settings.set(name, this); return this; }
    setDesc(text) { this.desc = text; return this; }
    setHeading() { return this; }
    setCta() { return this; }
    setDisabled() { return this; }
    setButtonText() { return this; }
    addOptions() { return this; }
    addToggle(make) { make(this); return this; }
    addDropdown(make) { make(this); return this; }
    addButton(make) { make(this); return this; }
    addText(make) { make(this); return this; }
    setValue(value) { this.value = value; return this; }
    onChange(callback) { this.change = callback; return this; }
    onClick(callback) { this.click = callback; return this; }
  }
  const {ClearSyncSettingTab} = load("settings", {
    obsidian: {Modal: class {}, Setting, PluginSettingTab: class { containerEl = new Element(); }},
  });
  let log = "";
  const plugin = {
    auth: {session: () => null},
    prefs: {debug: false, debugNotices: false, debugCountdown: false, debugLog: false},
    syncState: () => "",
    status: () => "Disconnected",
    debugText: () => log,
    update(values) {
      Object.assign(this.prefs, values);
      tab.refresh();
    },
  };
  const tab = new ClearSyncSettingTab({}, plugin);
  tab.display();
  assert.equal(settings.has("Trigger and timing notices"), false);
  assert.equal(settings.has("Countdown"), false);
  assert.equal(settings.has("Debug log"), false);
  assert.equal(settings.has("Copy debug log"), false);

  settings.get("Debug mode").change(true);
  for (const name of ["Trigger and timing notices", "Countdown", "Debug log"]) {
    assert.equal(settings.get(name).value, false);
    settings.get(name).change(true);
  }
  assert.deepEqual(plugin.prefs, {debug: true, debugNotices: true, debugCountdown: true, debugLog: true});

  const copy = settings.get("Copy debug log");
  const output = nodes.find(node => node.tag === "pre" && node.textContent === "No debug events recorded.");
  assert.ok(output);
  await copy.click();
  assert.equal(copy.desc, "No debug events recorded.");

  log = "2026-12-18 10:20 Sync completed";
  tab.refreshState();
  assert.equal(output.textContent, log);
  const original = Object.getOwnPropertyDescriptor(globalThis, "navigator");
  t.after(() => {
    if (original) Object.defineProperty(globalThis, "navigator", original);
    else delete globalThis.navigator;
  });
  let copied;
  const clipboard = {writeText: async text => { copied = text; }};
  Object.defineProperty(globalThis, "navigator", {configurable: true, value: {clipboard}});
  await copy.click();
  assert.equal(copied, log);
  assert.equal(copy.desc, "Debug log copied.");
  clipboard.writeText = async () => { throw new Error("private details"); };
  await copy.click();
  assert.equal(copy.desc, "Unable to copy the debug log. You can select the text below.");
  settings.get("Debug mode").change(false);
  assert.equal(settings.has("Copy debug log"), false);
  assert.equal(nodes.some(node => node.textContent === log), false);
});
