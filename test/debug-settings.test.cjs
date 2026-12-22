const {test} = require("node:test");
const assert = require("node:assert/strict");
const load = require("./load.cjs");

function fixture(appKey = "test") {
  const buttons = new Map();
  const settings = new Map();
  const nodes = [];
  const doc = {};
  class Element {
    ownerDocument = doc;
    createEl(tag, options) {
      const node = Object.assign(new Element(), {tag, textContent: options?.text});
      this.firstElementChild ??= node;
      nodes.push(node);
      return node;
    }
    createSpan(options) { return this.createEl("span", options); }
    empty() {
      buttons.clear();
      settings.clear();
      nodes.length = 0;
      doc.activeElement = doc.body;
      this.scrollTop = 0;
      if (this.parentElement) this.parentElement.scrollTop = 0;
    }
    querySelectorAll(selector) {
      if (selector === "[aria-label]") return nodes.filter(n => n["aria-label"]);
      return nodes.filter(n => n.tag === "details" && (selector === "details" || n.open));
    }
    contains(node) { return nodes.includes(node); }
    setAttribute(key, value) {
      this[key] = value;
      if (key === "aria-label") nodes.push(this);
    }
    getAttribute(key) { return this[key]; }
    focus() { doc.activeElement = this; }
    setSelectionRange(start, end) { this.selectionStart = start; this.selectionEnd = end; }
    setText(text) { this.textContent = text; }
  }
  doc.body = new Element();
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
    setDisabled(disabled) { this.disabled = disabled; return this; }
    setButtonText(label) { this.label = label; return this; }
    addOptions() { return this; }
    addToggle(make) { make(this); return this; }
    addDropdown(make) { make(this); return this; }
    addButton(make) { make(this); return this; }
    addText(make) { this.inputEl.tagName = "INPUT"; make(this); return this; }
    setValue(value) { this.value = value; return this; }
    onChange(callback) { this.change = callback; return this; }
    onClick(callback) { this.click = callback; buttons.set(this.label, this); return this; }
  }
  const {ClearSyncSettingTab} = load("settings", {
    "./key": { APP_KEY: appKey, APP_FOLDER_NAME: "ClearSync" },
    obsidian: {Modal: class {}, Setting, PluginSettingTab: class { containerEl = new Element(); }},
  });
  return {ClearSyncSettingTab, settings, nodes, doc, buttons, Element};
}

test("settings guide exposes one next step and hides after the first sync", () => {
  const {ClearSyncSettingTab, settings, nodes, buttons} = fixture();
  const actions = [];
  let step = 1;
  const plugin = {
    prefs: {}, setupStep: () => step, syncState: () => "", status: () => "",
    auth: {session: () => step === 1 ? null : {region: "US", account: "42"}},
    root: () => step === 2 ? undefined : {id: 8, path: "/Test"},
    connect: () => actions.push("connect"), choose: () => actions.push("choose"),
    sync: () => actions.push("sync"), lastResult: () => "", backupUsage: async () => null,
  };
  const tab = new ClearSyncSettingTab({}, plugin);
  for (const label of ["Connect", "Choose folder", "Preview first sync"]) {
    tab.display();
    assert.ok(nodes.some(n => n.textContent === "Set up ClearSync"));
    assert.ok(nodes.some(n => n.textContent === "Step " + step + " of 3"));
    assert.equal(nodes.filter(n => n["aria-current"] === "step").length, 1);
    assert.equal(settings.has("Sync now"), false);
    assert.equal(buttons.has("Choose"), step === 3);
    assert.equal(buttons.has("Disconnect"), step > 1);
    if (step === 3) assert.ok(nodes.some(n => n.textContent === "/Applications/ClearSync/Test"));
    buttons.get(label).click();
    step++;
  }
  assert.deepEqual(actions, ["connect", "choose", "sync"]);
  step = null;
  tab.display();
  assert.ok(!nodes.some(n => n.textContent === "Set up ClearSync"));
  assert.ok(settings.has("Sync now"));
});

test("setup cannot connect without a public app key", () => {
  const {ClearSyncSettingTab, buttons} = fixture("");
  new ClearSyncSettingTab({}, {
    prefs: {}, setupStep: () => 1, syncState: () => "", status: () => "",
    auth: {session: () => null},
  }).display();
  assert.equal(buttons.get("Connect").disabled, true);
});

test("debug settings expose independent opt-ins and safely display and copy the current log", async t => {
  const {ClearSyncSettingTab, settings, nodes, doc, Element} = fixture();
  let log = "";
  const plugin = {
    auth: {session: () => null}, setupStep: () => 1,
    prefs: {debug: false, debugNotices: false, debugCountdown: false, debugLog: false},
    syncState: () => "",
    status: () => "Disconnected",
    debugText: () => log,
    update(values) {
      Object.assign(this.prefs, values);
      tab.refreshAfterSave();
    },
  };
  const tab = new ClearSyncSettingTab({}, plugin);
  tab.display();
  assert.equal(settings.has("Trigger and timing notices"), false);
  assert.equal(settings.has("Countdown"), false);
  assert.equal(settings.has("Debug log"), false);
  assert.equal(settings.has("Copy debug log"), false);

  const panel = tab.containerEl;
  panel.parentElement = Object.assign(new Element(), {scrollTop: 125});
  panel.scrollTop = 350;
  const details = () => nodes.find(n => n.tag === "details" && n.firstElementChild.textContent === "Diagnostics");
  details().open = true;
  const toggle = settings.get("Debug mode");
  toggle.toggleEl.focus();
  toggle.change(true);
  assert.equal(panel.scrollTop, 350);
  assert.equal(panel.parentElement.scrollTop, 125);
  assert.equal(doc.activeElement, settings.get("Debug mode").toggleEl);
  assert.ok(details().open);
  const field = () => settings.get("Deletion threshold (files)");
  field().change("123");
  field().inputEl.focus();
  field().inputEl.setSelectionRange(1, 2);
  tab.refreshAfterSave();
  assert.equal(field().value, "123");
  assert.equal(doc.activeElement, field().inputEl);
  assert.equal(doc.activeElement.selectionStart, 1);
  assert.equal(doc.activeElement.selectionEnd, 2);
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
