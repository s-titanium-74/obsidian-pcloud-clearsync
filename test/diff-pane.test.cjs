const {test} = require("node:test");
const assert = require("node:assert/strict");
const load = require("./load.cjs");
const tick = () => new Promise(resolve => setImmediate(resolve));

async function comparison(local, remote) {
  const nodes = [];
  class Element {
    addClass(...classes) { this.classes.push(...classes); }
    classes = [];
    children = [];
    createEl(tag, options = {}) {
      const child = Object.assign(new Element(), {tag, text: options.text, attr: options.attr});
      if (options.cls) child.addClass(options.cls);
      this.children.push(child);
      nodes.push(child);
      return child;
    }
    createSpan(options) { return this.createEl("span", options); }
    createDiv(options) { return this.createEl("div", options); }
    setText(text) { this.text = text; }
    scrollIntoView(options) { this.scrollOptions = options; }
    empty() { this.children.length = 0; this.text = ""; }
  }
  class Modal {
    titleEl = new Element();
    contentEl = new Element();
    open() { this.onOpen(); }
    close() { this.onClose(); }
  }
  const {showSync} = load("sync-ui", {obsidian: {Modal}});
  const version = {hash: "fixture", size: 8, mtime: 1000};
  const plan = {large: false, steps: [
    {path: "fixture.md", local: version, remote: version, action: "upload", reason: "Fixture", conflict: true},
  ]};
  const engine = {preview: async () => plan, compare: async () => ({local, remote})};
  const life = new AbortController();
  const done = showSync({}, {id: 1, path: "/test"}, engine, {mode: "manual", policy: "ask", days: 30}, life.signal, () => {});
  await tick();
  const button = nodes.find(node => node.text === "Compare text");
  const pane = nodes.find(node => node.attr?.role === "region");
  assert.equal(pane.hidden, true);
  button.onclick();
  await tick();
  assert.equal(pane.hidden, false);
  assert.equal(button.text, "Hide comparison");
  return {pane, button, async close() { life.abort(); await done; }};
}

test("comparison pane is scrollable, labelled and shows additions, removals and line numbers", async () => {
  const {pane, button, close} = await comparison("same\n<old>\nend", "same\n<new>\nextra\nend");
  assert.equal(pane.attr["aria-label"], "Local and pCloud text comparison");
  assert.equal(pane.tabIndex, 0);
  assert.ok(pane.classes.includes("pcloud-clearsync-diff"));
  const [legend, unchanged, removed, added, extra, end] = pane.children;
  assert.ok(legend.classes.includes("pcloud-clearsync-diff-legend"));
  assert.equal(legend.children[0].text, "Text comparison");
  assert.deepEqual(legend.children[1].children.map(node => node.text), ["− Local only (1)", "+ pCloud only (2)", "Unmarked lines match"]);
  assert.ok(legend.children[1].children[0].classes.includes("pcloud-clearsync-removed"));
  assert.ok(legend.children[1].children[1].classes.includes("pcloud-clearsync-added"));
  assert.deepEqual(pane.scrollOptions, {block: "nearest"});

  const text = row => row.children[2].text;
  const numbers = row => row.children.slice(0, 2).map(node => node.text);
  assert.deepEqual(numbers(unchanged), ["1", "1"]);
  assert.deepEqual(numbers(removed), ["2", ""]);
  assert.deepEqual(numbers(added), ["", "2"]);
  assert.deepEqual(numbers(extra), ["", "3"]);
  assert.deepEqual(numbers(end), ["3", "4"]);
  assert.equal(text(removed), "- <old>");
  assert.equal(text(added), "+ <new>");
  assert.ok(removed.classes.includes("pcloud-clearsync-removed"));
  assert.ok(added.classes.includes("pcloud-clearsync-added"));
  assert.ok(removed.children[2].classes.includes("pcloud-clearsync-diff-content"));
  button.onclick();
  assert.equal(pane.hidden, true);
  assert.equal(pane.children.length, 0);
  await close();
});

test("long comparisons show both complete versions with wrapping instead of computing line differences", async () => {
  const local = Array.from({length: 401}, (_, i) => `local ${i}`).join("\n");
  const remote = "remote " + "x".repeat(500);
  const {pane, close} = await comparison(local, remote);
  const [legend, localSection, remoteSection] = pane.children;
  assert.ok(legend.children.some(node => node.text === "Long text. Complete versions shown below."));
  assert.deepEqual(localSection.children.map(node => node.text), ["Local", local]);
  assert.deepEqual(remoteSection.children.map(node => node.text), ["pCloud", remote]);
  for (const section of [localSection, remoteSection]) {
    assert.ok(section.children[1].classes.includes("pcloud-clearsync-diff-version"));
  }
  await close();
});
