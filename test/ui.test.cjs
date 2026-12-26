const {test} = require("node:test");
const assert = require("node:assert/strict");
const load = require("./load.cjs");
const tick = () => new Promise(resolve => setImmediate(resolve));

function setup() {
  const nodes = [];
  class Element {
    addClass(...classes) { this.classes = classes; }
    createEl(tag, {text} = {}) {
      const node = Object.assign(new Element(), {tag, text});
      nodes.push(node);
      return node;
    }
    createSpan(options) { return this.createEl("span", options); }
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

const options = { mode:"manual", policy:"ask", preferLocal:false, days:30 };
const version = {hash:"abc", size:8, mtime:1000};

test("manual review shows decisions and text comparison, and requires confirmation for current large selection", async () => {
  const {showSync, nodes, button} = setup();
  const results = [];
  const plan = {large:true, baselineSize:4, steps:[
    {path:"a.md", local:version, action:"delete-local", reason:"Removed remotely", conflict:false},
    {path:"b.md", local:version, remote:version, action:"upload", reason:"Newer local edit", conflict:true},
    {path:"c.md", remote:version, action:"delete-remote", reason:"Removed locally", conflict:false},
  ]};
  const engine = {
    preview: async () => plan,
    async apply(reviewed, confirmed, days, signal, progress, choices) {
      assert.equal(reviewed, plan);
      assert.equal(confirmed, true);
      assert.equal(days, 30);
      assert.equal(signal.aborted, false);
      assert.equal(choices.get("b.md"), "remote");
      progress({done:1, total:3, path:"b.md"});
      return 0;
    },
    async compare(reviewed, path) {
      assert.equal(reviewed, plan);
      assert.equal(path, "b.md");
      return {local:"same\nlocal line", remote:"same\nremote line"};
    },
  };
  const done = showSync({}, {id:1, path:"/test"}, engine, options,
    new AbortController().signal, status => results.push(status));
  await tick();
  assert.ok(button("Suggested: Delete local — Removed remotely"));
  assert.ok(button("Suggested: Upload · Conflict — Newer local edit"));
  const selects = nodes.filter(n => n.tag === "select");
  assert.equal(selects[1].value, "defer");
  assert.ok(button("Restore local version to pCloud"));
  assert.ok(button("Restore pCloud version to local"));
  button("Compare text").onclick();
  await tick();
  assert.ok(button("- local line"));
  assert.ok(button("+ remote line"));
  const apply = button("Apply plan");
  assert.ok(apply.disabled);
  const confirm = nodes.find(n => n.tag === "input");
  confirm.checked = true;
  confirm.onchange();
  assert.equal(apply.disabled, false);
  button("Use pCloud").onclick();
  assert.equal(selects[1].value, "remote");
  assert.equal(apply.disabled, true);
  confirm.checked = true;
  confirm.onchange();
  apply.onclick();
  await tick();
  assert.equal(results.at(-1), "Sync completed.");
  button("Close").onclick();
  await done;
});

test("deferring a large deletion can remove confirmation and preserves pending choices", async () => {
  const {showSync, nodes, button} = setup();
  const results = [];
  const plan = {large:true, baselineSize:2, steps:[
    {path:"a.md", local:version, action:"delete-local", reason:"Removed remotely"},
    {path:"b.md", remote:version, action:"delete-remote", reason:"Removed locally"},
  ]};
  const engine = {preview: async () => plan, async apply(_, confirmed, _days, _signal, _progress, choices) {
    assert.equal(confirmed, false);
    assert.equal(choices.get("a.md"), "defer");
    return 0;
  }};
  const done = showSync({}, {id:1,path:"/test"}, engine, options, new AbortController().signal,
    status => results.push(status));
  await tick();
  const apply = button("Apply plan");
  assert.ok(apply.disabled);
  const select = nodes.find(n => n.tag === "select");
  select.value = "defer";
  select.onchange();
  assert.equal(apply.disabled, false);
  apply.onclick();
  await tick();
  assert.equal(results.at(-1), "Sync completed with 1 deferred changes pending.");
  button("Close").onclick();
  await done;
});

test("automatic run displays completion without presenting an Apply button", async () => {
  const {showSync, button} = setup();
  let applied = 0;
  const results = [];
  const plan = {large:false, steps:[{path:"new.md", local:version, action:"upload", reason:"New local file"}]};
  const engine = {preview:async () => plan, apply:async () => {applied++; return 0;}};
  const done = showSync({}, {id:1,path:"/test"}, engine, {...options, mode:"auto"}, new AbortController().signal,
    status => results.push(status));
  await tick();
  assert.equal(applied, 1);
  assert.equal(button("Apply plan"), undefined);
  assert.equal(results.at(-1), "Applied 1 change.");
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
  const done = showSync({}, {id:1, path:"/test"}, engine, options, life.signal, () => {});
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
    createDiv(options) { return this.createEl("div", options); }
    createSpan(options) { return this.createEl("span", options); }
    createEl(tag, { text } = {}) {
      const node = { tag, text, createEl: this.createEl, createDiv: this.createDiv, createSpan: this.createSpan, setAttribute() {}, setText(value) { this.text = value; } };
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
  const { pickRoot } = load("settings", { obsidian: { Modal, Setting, setIcon() {}, PluginSettingTab: class {} } });
  const session = { region: "US", account: "1", token: "synthetic" };
  const click = text => nodes.find(node => node.text === text).onclick();
  const selected = pickRoot({}, session, new AbortController().signal);
  await tick();
  assert.ok(nodes.some(node => node.text === "/Applications/<app folder>"));
  nodes.find(node => node.tag === "button" && !node.text).onclick();
  await tick();
  assert.ok(nodes.some(node => node.text === "/Applications/<app folder>/Nested"));
  click("App folder");
  await tick();
  click("Use this folder");
  assert.deepEqual(await selected, { id: 123, path: "/" });
  assert.deepEqual(requested, [0, 124, 123]);

  const direct = pickRoot({}, session, new AbortController().signal);
  await tick();
  click("Use this folder");
  assert.deepEqual(await direct, { id: 123, path: "/" });
});

test("successful manual and automatic syncs close after a short confirmation", async t => {
  t.mock.timers.enable({apis: ["setTimeout"]});
  for (const mode of ["manual", "auto"]) {
    const {showSync, button} = setup();
    const engine = {
      preview: async () => ({large:false, steps:[{path:"note.md", local:version, action:"upload"}]}),
      apply: async () => 0,
    };
    let closed = false;
    const done = showSync({}, {id:1,path:"/"}, engine, {...options, mode}, new AbortController().signal,
      () => {}).then(() => { closed = true; });
    await tick();
    if (mode === "manual") {
      t.mock.timers.tick(3000);
      assert.ok(!closed);
      button("Apply plan").onclick();
      await tick();
    }
    assert.ok(button("Close"));
    t.mock.timers.tick(1199);
    await tick();
    assert.ok(!closed);
    t.mock.timers.tick(1);
    await done;
    assert.ok(closed);
  }
});

test("failures and deferred decisions stay visible until closed", async t => {
  t.mock.timers.enable({apis: ["setTimeout"]});
  for (const failure of [true, false]) {
    const {showSync, button} = setup();
    const engine = {
      preview: async () => ({large:false, steps:[
        {path:"note.md", local:version, remote:version, action:"upload", conflict:!failure},
      ]}),
      apply: async () => { if (failure) throw Error("failed"); return 0; },
    };
    let closed = false;
    const done = showSync({}, {id:1,path:"/"}, engine, options, new AbortController().signal,
      () => {}).then(() => { closed = true; });
    await tick();
    button("Apply plan").onclick();
    await tick();
    t.mock.timers.tick(5000);
    await tick();
    assert.equal(closed, false);
    button("Close").onclick();
    await done;
  }
});

test("early dismissal and unload clear the pending close timer", async t => {
  const timers = new Set();
  t.mock.method(global, "setTimeout", callback => { timers.add(callback); return callback; });
  t.mock.method(global, "clearTimeout", callback => timers.delete(callback));
  for (const unload of [true, false]) {
    const {showSync, button} = setup();
    const life = new AbortController();
    const engine = {preview: async () => ({steps: []}), apply: async () => 0};
    const done = showSync({}, {id:1,path:"/"}, engine, {...options, mode:"semi"}, life.signal, () => {});
    await tick();
    assert.equal(timers.size, 1);
    if (unload) life.abort();
    else button("Close").onclick();
    await done;
    assert.equal(timers.size, 0);
  }
});

test("manual apply reports editing deferrals and keeps the result visible", async () => {
  const {showSync, button} = setup();
  const plan = {large:false, steps:[{path:"a.md", local:version, remote:version, action:"download", reason:"Changed"}]};
  const engine = {preview:async () => plan, apply:async () => 1};
  const results = [];
  const done = showSync({}, {id:1,path:"/test"}, engine, options, new AbortController().signal,
    (text, state) => results.push({text, state}));
  await tick();
  button("Apply plan").onclick();
  await tick();
  assert.equal(results.at(-1).state, "pending");
  assert.match(results.at(-1).text, /Markdown updates deferred: 1/);
  button("Close").onclick();
  await done;
});

test("first review only confirms a successful plan without pending decisions", async () => {
  for (const kind of ["matching", "cancel", "defer", "failed", "upload"]) {
    const {showSync, button, nodes} = setup();
    const reports = [];
    let applied = 0;
    const matched = kind === "matching";
    const engine = {
      preview: async () => ({large:false, baselineSize:0, steps:[
        {path:"note.md", local:version, remote:matched ? version : undefined, action:matched ? "skip" : "upload"},
      ]}),
      apply: async () => {
        applied++;
        if (kind === "failed") throw Error("failed");
        return 0;
      },
    };
    const done = showSync({}, {id:1, path:"/test"}, engine, options, new AbortController().signal,
      (_, outcome, reviewed) => reports.push({outcome, reviewed}), true);
    await tick();
    assert.equal(applied, 0);
    assert.ok(!reports.at(-1).reviewed);
    if (kind === "cancel") {
      button("Cancel").onclick();
    } else {
      if (kind === "defer") {
        const choice = nodes.find(n => n.tag === "select");
        choice.value = "defer";
        choice.onchange();
      }
      button(matched ? "Finish setup" : "Apply plan").onclick();
      await tick();
      button("Close").onclick();
    }
    await done;
    assert.equal(applied, kind === "cancel" ? 0 : 1);
    assert.equal(reports.some(r => r.reviewed && r.outcome === "clean"), matched || kind === "upload");
  }
});

test("blocked Android paths show a reason without an override and stay pending after review", async () => {
  const {showSync, nodes, button} = setup();
  const reason = "Name exceeds 255 UTF-8 bytes.";
  const plan = {large:false, steps:[
    {path:"long.md", remote:version, action:"defer", reason, conflict:false},
    {path:"ok.md", remote:version, action:"download", reason:"New file", conflict:false},
  ]};
  const results = [];
  const engine = {preview: async () => plan, apply: async () => 0};
  const done = showSync({}, {id:1, path:"/test"}, engine, options,
    new AbortController().signal, (message, state) => results.push({message, state}));
  await tick();
  assert.ok(button("Deferred — " + reason));
  assert.equal(nodes.filter(n => n.tag === "select").length, 1);
  assert.ok(nodes.some(n => n.text?.includes("1 downloads") && n.text.includes("1 deferred")));
  button("Apply plan").onclick();
  await tick();
  assert.equal(results.at(-1).state, "pending");
  assert.match(results.at(-1).message, /1 deferred/);
  button("Close").onclick();
  await done;
});
