const { test } = require("node:test");
const assert = require("node:assert/strict");
const { SyncStatus } = require("./load.cjs")("status");
const A = "key:US-123-456";
const B = "key:EU-123-789";

function fixture(initial = null) {
  let data = initial;
  let readError = false, writeError = false;
  let layout;
  const events = new Map();
  let updates = 0;
  const app = {
    workspace: { onLayoutReady: callback => { layout = callback; } },
    vault: {
      configDir: "VaultSettings",
      on: (name, callback) => {
        events.set(name, callback);
        return name;
      },
      offref: name => events.delete(name),
    },
    saveLocalStorage: (_key, value) => {
      if (writeError) throw new Error("blocked");
      data = structuredClone(value);
    },
    loadLocalStorage: () => {
      if (readError) throw new Error("blocked");
      return structuredClone(data);
    },
  };
  return {
    create: () => new SyncStatus(app, () => updates++),
    ready: () => layout?.(),
    emit: (name, path, oldPath) => events.get(name)?.({ path }, oldPath),
    readError: value => { readError = value; },
    writeError: value => { writeError = value; },
    storage: () => data,
    updates: () => updates,
    events,
  };
}
const clean = (status, scope = A) => status.finish(scope, status.begin(scope), "clean");

test("eligible events persist pending work per root, including while disconnected", () => {
  const f = fixture();
  let status = f.create();
  status.start();
  clean(status, A);
  clean(status, B);
  f.emit("create", "initial.md");
  assert.equal(status.label(A), "No pending changes observed");
  f.ready();
  for (const [event, path, oldPath] of [
    ["create", "notes/a.md"], ["modify", "notes/a.md"],
    ["delete", "notes/a.md"], ["rename", "notes/b.md", ".hidden"],
    ["rename", ".hidden", "notes/b.md"], ["rename", "VaultSettings/a", "notes/a.md"],
  ]) {
    f.emit(event, path, oldPath);
    assert.match(status.label(A), /Pending/);
    assert.match(status.label(B), /Pending/);
    clean(status, A);
    assert.equal(status.label(A), "No pending changes observed");
    assert.match(status.label(B), /Pending/);
  }
  f.emit("modify", "private-name.md");
  assert.doesNotMatch(JSON.stringify(f.storage()), /private-name/);
  status.stop();
  assert.equal(f.events.size, 0);
  status = f.create();
  assert.match(status.label(A), /Pending/);
  assert.match(status.label(B), /Pending/);
});

test("ignored events include both sides of excluded renames and initial layout", () => {
  const f = fixture();
  const status = f.create();
  status.start();
  clean(status);
  f.emit("modify", "notes/a.md");
  f.ready();
  const old = f.updates();
  f.emit("modify", ".obsidian/a");
  f.emit("create", "vaultsettings/a");
  f.emit("delete", "notes/.clearsync-stage-private");
  f.emit("rename", ".hidden", "VaultSettings");
  assert.equal(f.updates(), old);
  assert.equal(status.label(A), "No pending changes observed");
  status.stop();
  status.start();
  status.stop();
  f.ready();
  assert.equal(f.events.size, 0);
});

test("interrupted, failed, cancelled, and reviewed work remain pending across reload", () => {
  const f = fixture();
  let status = f.create();
  status.begin(A);
  assert.equal(status.label(A), "Sync in progress");
  status.stop();
  status = f.create();
  assert.match(status.label(A), /interrupted/);
  for (const state of ["pending", "failed", "cancelled"]) {
    status.finish(A, status.begin(A), state);
    status = f.create();
    assert.match(status.label(A), /Pending/);
    if (state !== "pending") assert.match(status.label(A), new RegExp(state));
  }
  clean(status);
  assert.equal(f.create().label(A), "No pending changes observed");
});

test("changes during a sync cannot be cleared by its successful result", () => {
  const f = fixture();
  const status = f.create();
  status.start();
  f.ready();
  const generation = status.begin(A);
  f.emit("modify", "user.md");
  status.finish(A, generation, "clean");
  assert.match(status.label(A), /Pending/);
  clean(status);
  assert.equal(status.label(A), "No pending changes observed");
});

test("verified local writes do not dirty their own root but dirty other roots", () => {
  const f = fixture();
  const status = f.create();
  status.start();
  f.ready();
  clean(status, B);
  const generation = status.begin(A);
  status.writing("notes/download.md");
  f.emit("create", "notes");
  f.emit("rename", "notes/.clearsync-old-private", "notes/download.md");
  f.emit("rename", "notes/download.md", "notes/.clearsync-stage-private");
  status.written("notes/download.md", true);
  status.finish(A, generation, "clean");
  assert.equal(status.label(A), "No pending changes observed");
  assert.match(status.label(B), /Pending/);

  const next = status.begin(A);
  status.writing("notes/download.md");
  f.emit("modify", "notes/download.md");
  status.written("notes/download.md", false);
  status.finish(A, next, "clean");
  assert.match(status.label(A), /Pending/);

  const concurrent = status.begin(A);
  status.writing("notes/download.md");
  f.emit("modify", "notes/edited.md");
  status.written("notes/download.md", true);
  status.finish(A, concurrent, "clean");
  assert.match(status.label(A), /Pending/);
});

test("storage failure remains safe and unknown data or legacy settings do not imply a successful sync", () => {
  for (const data of [null, { version: 0 }, { version: 1, generation: -1 }, { results: { [A]: "Success" } }]) {
    assert.equal(fixture(data).create().label(A), "Sync status unknown");
  }
  const f = fixture();
  f.readError(true);
  const status = f.create();
  assert.equal(status.label(A), "Pending status unavailable");
  f.writeError(true);
  assert.doesNotThrow(() => clean(status));
  assert.equal(status.label(A), "Pending status unavailable");
  status.start();
  f.ready();
  f.emit("modify", "secret.md");
  assert.match(status.label(A), /Pending/);
  f.writeError(false);
  f.readError(false);
  f.emit("delete", "secret.md");
  assert.match(f.create().label(A), /Pending/);
  clean(status);
  assert.equal(f.create().label(A), "No pending changes observed");
});

test("ribbon state reflects the status and silent adapter mutations dirty other roots", () => {
  const f = fixture();
  const status = f.create();
  assert.equal(status.icon(A), "cloud");
  clean(status, B);
  assert.equal(status.icon(B), "cloud-check");
  const generation = status.begin(A);
  assert.equal(status.icon(A), "refresh-cw");
  status.writing("download.md");
  status.written("download.md", true);
  status.finish(A, generation, "clean");
  assert.equal(status.icon(A), "cloud-check");
  assert.equal(status.icon(B), "cloud-alert");
});
