const { test } = require("node:test");
const assert = require("node:assert/strict");
const load = require("./load.cjs");
const tick = () => new Promise(resolve => setImmediate(resolve));
const root = { id: 123, path: "/" };
const child = { id: 124, path: "/Notes" };

async function picker(create) {
  const nodes = [];
  const calls = [];
  const controller = new AbortController();
  class Cloud {
    constructor(_, parent) { this.parent = parent; }
    static async discover() { return { root, children: [] }; }
    async folders() { return this.parent === root && calls.length ? [child] : []; }
    createFolder(name, signal) {
      calls.push({ parent: this.parent, name, signal });
      return create();
    }
  }
  class Modal {
    contentEl = {
      empty() { nodes.length = 0; },
      createEl(tag, options) {
        const el = { tag, text: options?.text, value: "", focus() {}, setAttribute() {},
          setText(value) { this.text = value; } };
        nodes.push(el);
        return el;
      },
    };
    setTitle() {}
    open() { this.onOpen(); }
    close() { this.onClose(); }
  }
  class Setting {
    buttons = [];
    setName() { return this; }
    setDisabled(value) { this.buttons.forEach(b => b.setDisabled(value)); }
    addButton(configure) {
      const button = {
        setButtonText(label) { this.text = label; return this; },
        setCta() { return this; },
        setDisabled(value) { this.disabled = value; return this; },
        onClick(fn) { this.click = fn; return this; },
      };
      configure(button);
      nodes.push(button);
      this.buttons.push(button);
      return this;
    }
  }
  const {pickRoot} = load("settings", {
    obsidian: { Modal, Setting, PluginSettingTab: class {} }, "./cloud": { Cloud }, "./key": {APP_FOLDER_NAME:"Test App"},
  });
  const result = pickRoot({}, {}, controller.signal);
  await tick();
  const button = text => nodes.find(n => n.text === text);
  const type = value => {
    const input = nodes.find(n => n.tag === "input");
    input.value = value;
    input.oninput();
  };
  return {nodes, button, type, calls, result, controller};
}

test("an empty app folder offers creation and explicit selection of the created child", async () => {
  const {nodes, button, type, calls, result} = await picker(async () => child);
  assert.ok(nodes.some(n => n.text?.includes("app folder (/)")));
  assert.ok(nodes.some(n => n.text?.includes("No subfolders")));
  assert.ok(button("In pCloud Drive: /Applications/Test App"));
  const stale = button("Use this folder");
  button("New folder").click();
  stale.click();
  type("  ");
  assert.ok(button("Create").disabled);
  type("Notes");
  const submit = button("Create").click;
  await Promise.all([submit(), submit()]);
  assert.equal(calls.length, 1);
  assert.equal(calls[0].name, "Notes");
  assert.equal(calls[0].parent, root);
  assert.ok(button("/Notes (ID 124)"));
  assert.ok(button("In pCloud Drive: /Applications/Test App/Notes"));
  button("Use this folder").click();
  assert.deepEqual(await result, child);
});

test("back does not create a folder and cancel after creation keeps the saved root unchanged", async () => {
  const {button, type, calls, result} = await picker(async () => child);
  button("New folder").click();
  type("Draft");
  button("Back").click();
  await tick();
  assert.equal(calls.length, 0);
  button("New folder").click();
  type("Notes");
  await button("Create").click();
  button("Cancel").click();
  assert.equal(await result, undefined);
});

test("a failed creation can be retried and closing ignores a late result", async () => {
  const pending = Promise.withResolvers();
  let fail = true;
  const {nodes, button, type, calls, controller, result} = await picker(async () => {
    if (fail) throw new Error("private details");
    return pending.promise;
  });
  button("New folder").click();
  type("Notes");
  await button("Create").click();
  assert.ok(!button("Create").disabled);
  assert.ok(nodes.some(n => n.text?.includes("Operation failed")));
  assert.ok(!nodes.some(n => n.text?.includes("private details")));
  fail = false;
  const submitted = button("Create").click();
  controller.abort();
  assert.equal(await result, undefined);
  assert.ok(calls[1].signal.aborted);
  pending.resolve(child);
  await submitted;
  assert.equal(button("Use this folder"), undefined);
});
