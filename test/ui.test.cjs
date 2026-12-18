const {test} = require("node:test");
const assert = require("node:assert/strict");
const load = require("./load.cjs");
const tick = () => new Promise(resolve => setImmediate(resolve));

function setup() {
  const nodes = [];
  class Element {
    style = {};
    createEl(tag, {text} = {}) {
      const node = Object.assign(new Element(), {tag, text});
      nodes.push(node);
      return node;
    }
    createDiv() { return this.createEl("div"); }
    setText(text) { this.text = text; }
    empty() { this.text = ""; }
  }
  class Modal {
    titleEl = new Element();
    contentEl = new Element();
    open() { this.onOpen(); }
    close() { this.onClose(); }
  }
  const ui = load("sync-ui", {obsidian: {Modal}});
  return {...ui, nodes, button: name => nodes.find(n => n.text === name)};
}

test("large previews show conflict and deletion decisions and require separate confirmation", async () => {
  const {showSync, nodes, button} = setup();
  const results = [];
  const plan = {large:true, steps:[
    {path:"a.md", action:"delete-local", reason:"Removed remotely"},
    {path:"b.md", action:"upload", reason:"Newer local edit", conflict:true},
  ]};
  const engine = {
    preview: async () => plan,
    async apply(reviewed, confirmed, days, signal, progress) {
      assert.equal(reviewed, plan);
      assert.equal(confirmed, true);
      assert.equal(days, 30);
      assert.equal(signal.aborted, false);
      progress({done:1, total:2, path:"b.md"});
    },
  };
  const done = showSync({}, {id:1, path:"/test"}, engine, false, 30,
    new AbortController().signal, status => results.push(status));
  await tick();
  assert.ok(button("Delete local — Removed remotely"));
  assert.ok(button("Upload · Conflict — Newer local edit"));
  const apply = button("Apply plan");
  assert.ok(apply.disabled);
  const confirm = nodes.find(n => n.tag === "input");
  confirm.checked = true;
  confirm.onchange();
  assert.equal(apply.disabled, false);
  apply.onclick();
  await tick();
  assert.deepEqual(results, ["Sync completed."]);
  button("Close").onclick();
  await done;
});

test("unloading mid-preview aborts work, waits for settlement and never offers Apply", async () => {
  const {showSync, button} = setup();
  const life = new AbortController();
  let scanSignal, release;
  const engine = {preview: (_, signal) => {
    scanSignal = signal;
    return new Promise(resolve => {release = resolve;});
  }};
  const done = showSync({}, {id:1, path:"/test"}, engine, false, 30, life.signal, () => {});
  await tick();
  life.abort();
  assert.ok(scanSignal.aborted);
  release({steps:[]});
  await done;
  assert.equal(button("Apply plan"), undefined);
});

test("folder picker stores the resolved app root ID and navigates using exact folder IDs", async t => {
  const oldFetch = global.fetch;
  t.after(() => { global.fetch = oldFetch; });
  const requested = [];
  global.fetch = async (href, options) => {
    assert.equal(new URL(href).pathname, "/listfolder");
    const id = Number(options.body.get("folderid"));
    requested.push(id);
    const folderid = id === 0 ? 123 : id;
    const contents = folderid === 123
      ? [{ folderid: 124, isfolder: true, parentfolderid: 123, name: "Nested" }] : [];
    return new Response(JSON.stringify({ result: 0, metadata: { folderid, isfolder: true, contents } }));
  };

  let nodes = [];
  class Element {
    createEl(tag, { text }) {
      const node = { tag, text, setText(value) { this.text = value; } };
      nodes.push(node);
      return node;
    }
    empty() { nodes = []; }
  }
  class Modal {
    contentEl = new Element();
    setTitle() {}
    open() { this.onOpen(); }
    close() { this.onClose(); }
  }
  class Setting {
    setName() { return this; }
    addButton(configure) {
      const button = {
        setButtonText(text) { this.text = text; return this; },
        setCta() { return this; },
        onClick(callback) { this.onclick = callback; return this; },
      };
      configure(button);
      nodes.push(button);
      return this;
    }
  }
  const { pickRoot } = load("settings", { obsidian: { Modal, Setting, PluginSettingTab: class {} } });
  const session = { region: "US", account: "1", token: "synthetic" };
  const click = text => nodes.find(node => node.text === text).onclick();
  const selected = pickRoot({}, session, new AbortController().signal);
  await tick();
  assert.ok(nodes.some(node => node.text === "/ (ID 123)"));
  click("Open");
  await tick();
  assert.ok(nodes.some(node => node.text === "/Nested (ID 124)"));
  click("Up");
  await tick();
  click("Use this folder");
  assert.deepEqual(await selected, { id: 123, path: "/" });
  assert.deepEqual(requested, [0, 124, 123]);

  const direct = pickRoot({}, session, new AbortController().signal);
  await tick();
  click("Use this folder");
  assert.deepEqual(await direct, { id: 123, path: "/" });
});
