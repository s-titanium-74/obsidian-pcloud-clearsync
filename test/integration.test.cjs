const vaultApp = require("./vault.cjs");
const { test } = require("node:test");
const assert = require("node:assert/strict");
const { createHash } = require("node:crypto");
const fs = require("node:fs/promises");
const { tmpdir } = require("node:os");
const { join } = require("node:path");
const { buildSync } = require("esbuild");

// Assemble the real modules in one bundle, preserving shared path registries.
const { outputFiles } = buildSync({
  stdin: {
    contents: ["engine", "cloud", "local", "archive", "scan-cache"].map(name => "export * from './" + name + "';").join("\n"),
    resolveDir: join(__dirname, "../src")
  },
  bundle: true, platform: "browser", format: "cjs", write: false,
  define: {window: "globalThis"},
  external: ["obsidian", "fs"],
});
class FileSystemAdapter {}
const moduleFixture = { exports: {} };
new Function("module", "exports", "require", outputFiles[0].text)(
  moduleFixture, moduleFixture.exports,
  id => {
    if (id === "obsidian") return { FileSystemAdapter, Platform: { isDesktop: true, isDesktopApp: true } };
    if (id === "fs") return { promises: fs };
    throw new Error("Unexpected module: " + id);
  }
);
const { Engine, Cloud, Local, Archive, loadScans, saveScans } = moduleFixture.exports;
const signal = new AbortController().signal;
const text = data => new TextDecoder().decode(data);
const bytes = value => new TextEncoder().encode(value);

function vaultAdapter(root) {
  const absolute = path => join(root, path);
  return {
    getBasePath: () => root,
    async stat(path) {
      try {
        const stat = await fs.stat(absolute(path));
        return { type: stat.isDirectory() ? "folder" : "file", size: stat.size, mtime: stat.mtimeMs };
      } catch (error) {
        if (error.code === "ENOENT") return null;
        throw error;
      }
    },
    async list(path) {
      const entries = await fs.readdir(absolute(path), { withFileTypes: true });
      const fullPath = entry => path ? path + "/" + entry.name : entry.name;
      return {
        files: entries.filter(entry => !entry.isDirectory()).map(fullPath),
        folders: entries.filter(entry => entry.isDirectory()).map(fullPath),
      };
    },
    exists: path => fs.access(absolute(path)).then(() => true, () => false),
    mkdir: path => fs.mkdir(absolute(path)),
    read: path => fs.readFile(absolute(path), "utf8"),
    write: (path, data) => fs.writeFile(absolute(path), data),
    readBinary: async path => Uint8Array.from(await fs.readFile(absolute(path))).buffer,
    writeBinary: (path, data) => fs.writeFile(absolute(path), new Uint8Array(data)),
    rename: (source, destination) => fs.rename(absolute(source), absolute(destination)),
    remove: path => fs.unlink(absolute(path)),
    rmdir: (path, recursive) => fs.rm(absolute(path), { recursive }),
  };
}

class FakePcloud {
  listings = [];
  recursive = true;
  // pCloud returned these fields for the EU. The US returns MD5 instead of SHA-256.
  checksums(data) {
    return { sha1: createHash("sha1").update(data).digest("hex"), sha256: createHash("sha256").update(data).digest("hex") };
  }
  listing(folder, expand) {
    const contents = [...this.entries.values()]
      .filter(entry => entry.metadata.parentfolderid === folder.folderid)
      .map(({metadata}) => expand && metadata.isfolder ? this.listing(metadata, true) : metadata);
    return { ...folder, contents };
  }

  entries = new Map();
  nextId = 1;
  mutations = 0;

  folder(parentfolderid, name) {
    const folderid = this.nextId++;
    this.entries.set(folderid, { metadata: { isfolder: true, folderid, parentfolderid, name } });
    return folderid;
  }

  file(parentfolderid, name, content) {
    const data = typeof content === "string" ? bytes(content) : content;
    const existing = this.child(parentfolderid, name);
    const fileid = existing?.metadata.fileid ?? this.nextId++;
    const metadata = {
      fileid, parentfolderid, isfolder: false, name, size: data.length,
      modified: new Date(Date.now()).toUTCString(),
      hash: data.reduce((value, byte) => (value * 31 + byte) >>> 0, 0),
    };
    this.entries.set(fileid, { metadata, data });
    return metadata;
  }

  child(parent, name) {
    return [...this.entries.values()].find(entry => entry.metadata.parentfolderid === parent && entry.metadata.name === name);
  }

  async fetch(href, options) {
    const url = new URL(href);
    assert.equal(options.redirect, "error");
    if (url.hostname === "c12.pcloud.com") {
      assert.equal(options.credentials, "omit");
      const file = this.entries.get(Number(url.pathname.slice(1)));
      return new Response(file.data);
    }
    assert.equal(url.hostname, "eapi.pcloud.com");
    const fields = options.body;
    assert.equal(fields.get("access_token"), "mock-token");
    const response = value => new Response(JSON.stringify({ result: 0, ...value }));
    const folderid = Number(fields.get("folderid"));
    const fileid = Number(fields.get("fileid"));
    const file = this.entries.get(fileid);

    switch (url.pathname) {
      case "/listfolder": {
        const folder = this.entries.get(folderid);
        if (!folder?.metadata.isfolder) return response({ result: 2005 });
        const recursive = fields.get("recursive") === "1";
        this.listings.push([folderid, recursive]);
        return response({ metadata: this.listing(folder.metadata, recursive && this.recursive) });
      }
      case "/getfilelink": return response({ hosts: ["c12.pcloud.com"], path: "/" + fileid });
      case "/stat": return response({ metadata: file.metadata });
      case "/checksumfile": return response({ ...this.checksums(file.data), metadata: file.metadata });
      case "/createfolder": {
        this.mutations++;
        return response({ metadata: this.entries.get(this.folder(folderid, fields.get("name"))).metadata });
      }
      case "/uploadfile": {
        this.mutations++;
        const part = fields.get("file");
        const metadata = this.file(folderid, part.name, new Uint8Array(await part.arrayBuffer()));
        return response({ metadata: [metadata], checksums: [this.checksums(this.entries.get(metadata.fileid).data)] });
      }
      case "/renamefile": {
        this.mutations++;
        const parent = Number(fields.get("tofolderid"));
        const name = fields.get("toname");
        const replaced = this.child(parent, name);
        if (replaced) this.entries.delete(replaced.metadata.fileid);
        file.metadata.parentfolderid = parent;
        file.metadata.name = name;
        return response({ metadata: {
          ...file.metadata, deletedfileid: replaced ? String(replaced.metadata.fileid) : undefined,
        } });
      }
      case "/deletefile":
        this.mutations++;
        this.entries.delete(fileid);
        return response({ metadata: file.metadata });
      default: throw new Error("Unexpected endpoint: " + url.pathname);
    }
  }
}

test("real stores and recovery archive cooperate through first sync, no-op, changes, deletions and recovery", async t => {
  const root = await fs.mkdtemp(join(tmpdir(), "clearsync-integration-"));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  const app = vaultApp(Object.assign(new FileSystemAdapter(), vaultAdapter(root)));
  await app.vault.adapter.mkdir(".obsidian");
  await app.vault.adapter.mkdir("local");
  await app.vault.adapter.write("local/first.md", "local original");

  const provider = new FakePcloud();
  const rootId = provider.folder(-1, "selected");
  const nested = provider.folder(rootId, "remote");
  provider.file(nested, "second.md", "remote original");
  const originalFetch = global.fetch;
  global.fetch = provider.fetch.bind(provider);
  t.after(() => { global.fetch = originalFetch; });

  const local = new Local(app);
  const cloud = new Cloud({ region: "EU", account: "1", token: "mock-token" }, { id: rootId, path: "/selected" });
  let archive = new Archive(app, "test-vault:EU:1:" + rootId);
  let engine = new Engine(local, cloud, archive);
  const preview = () => engine.preview(false, signal);
  const sync = plan => engine.apply(plan, true, 30, signal, () => {});

  const first = await preview();
  assert.deepEqual(provider.listings, [[rootId, true]]);
  assert.deepEqual(first.steps.map(step => [step.path, step.action]), [
    ["local/first.md", "upload"], ["remote/second.md", "download"],
  ]);
  await sync(first);
  assert.equal(text(await cloud.read("local/first.md", signal)), "local original");
  assert.equal(await app.vault.adapter.read("remote/second.md"), "remote original");
  assert.equal((await archive.snapshot()).size, 2);

  // Restart against durable state and verify steady state does not mutate either side.
  archive = new Archive(app, archive.scope);
  engine = new Engine(local, cloud, archive);
  const mutations = provider.mutations;
  const historySize = (await archive.history()).length;
  // An ignored recursive flag must trigger a complete walk, never a deletion.
  provider.listings.length = 0;
  provider.recursive = false;
  const steady = await preview();
  assert.deepEqual(provider.listings, [[rootId, true], [rootId, false], [nested, false],
    [provider.child(rootId, "local").metadata.folderid, false]]);
  assert.equal(steady.steps.length, 2);
  provider.recursive = true;
  assert.ok(steady.steps.every(step => step.action === "skip"));
  await sync(steady);
  assert.equal(provider.mutations, mutations);
  assert.equal((await archive.history()).length, historySize);

  await app.vault.adapter.write("local/first.md", "local edited");
  provider.file(nested, "second.md", "remote edited");
  const changed = await preview();
  assert.deepEqual(changed.steps.map(step => step.action), ["upload", "download"]);
  await sync(changed);
  assert.equal(text(await cloud.read("local/first.md", signal)), "local edited");
  assert.equal(await app.vault.adapter.read("remote/second.md"), "remote edited");
  const editHistory = await archive.history();
  const previous = editHistory.find(entry => entry.path === "local/first.md" && entry.backup);
  assert.equal(await archive.previewText(previous.backup), "local original");

  // Delete each file from a different side. Both unchanged survivors must be backed up.
  await app.vault.adapter.remove("local/first.md");
  provider.entries.delete(provider.child(nested, "second.md").metadata.fileid);
  const deleted = await preview();
  assert.deepEqual(deleted.steps.map(step => step.action), ["delete-remote", "delete-local"]);
  await sync(deleted);
  assert.equal(await cloud.read("local/first.md", signal), null);
  assert.equal(await local.read("remote/second.md", signal), null);
  assert.equal((await archive.snapshot()).size, 0);
  const deleteHistory = await archive.history();
  const backup = deleteHistory.find(entry => entry.outcome === "delete-local" && entry.backup);
  assert.equal(await archive.previewText(backup.backup), "remote edited");

  const recovered = await archive.restore(backup.backup, signal);
  assert.notEqual(recovered, "remote/second.md");
  assert.equal(await app.vault.adapter.read(recovered), "remote edited");
  assert.equal(await local.read("remote/second.md", signal), null);
  const recoveryPlan = await preview();
  assert.deepEqual(recoveryPlan.steps.map(step => [step.path, step.action]), [[recovered, "upload"]]);
});

test("repeated Markdown deferrals consume no backup capacity until the update can proceed", async t => {
  const root = await fs.mkdtemp(join(tmpdir(), "clearsync-preflight-"));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  const app = vaultApp(Object.assign(new FileSystemAdapter(), vaultAdapter(root)));
  await app.vault.adapter.mkdir(".obsidian");
  const provider = new FakePcloud();
  const rootId = provider.folder(-1, "selected");
  t.mock.method(global, "fetch", provider.fetch.bind(provider));
  const cloud = new Cloud({region: "EU", account: "1", token: "mock-token"}, {id: rootId, path: "/selected"});
  const archive = new Archive(app, "preflight:EU-1-" + rootId);
  const engine = new Engine(new Local(app), cloud, archive);
  const sync = async () => engine.apply(await engine.preview(false, signal), true, 30, signal, () => {});
  provider.file(rootId, "note.md", "original");
  await sync();
  const baseline = await archive.snapshot();

  provider.file(rootId, "note.md", Uint8Array.of(255));
  assert.equal(await sync(), 1);
  assert.equal(await sync(), 1);
  provider.file(rootId, "note.md", "valid");
  const unindexed = t.mock.method(app.vault, "getFileByPath", () => null);
  assert.equal(await sync(), 1);
  assert.equal((await archive.usage()).bytes, 0);
  assert.deepEqual(await archive.snapshot(), baseline);
  assert.equal(await app.vault.adapter.read("note.md"), "original");

  unindexed.mock.restore();
  assert.equal(await sync(), 0);
  assert.equal((await archive.usage()).bytes, bytes("original").length);
  assert.equal(await app.vault.adapter.read("note.md"), "valid");
});

test("restored scans detect same-size edits made while the app was closed", async t => {
  const root = await fs.mkdtemp(join(tmpdir(), "clearsync-restart-"));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  const provider = new FakePcloud();
  const rootId = provider.folder(-1, "selected");
  const scope = "fixture:EU-1-" + rootId;
  const originalFetch = global.fetch;
  global.fetch = provider.fetch.bind(provider);
  t.after(() => { global.fetch = originalFetch; });
  let stored;
  async function start() {
    const adapter = Object.assign(new FileSystemAdapter(), vaultAdapter(root));
    const app = {
      ...vaultApp(adapter),
      loadLocalStorage: () => stored ? JSON.parse(stored) : null,
      saveLocalStorage: (_, value) => { stored = JSON.stringify(value); },
    };
    const maps = await loadScans(app, scope);
    const local = new Local(app, undefined, maps.local);
    const cloud = new Cloud({region: "EU", account: "1", token: "mock-token"},
      {id: rootId, path: "/selected"}, undefined, undefined, maps.remote);
    const persist = scanSignal => saveScans(app, maps, scanSignal);
    const engine = new Engine(local, cloud, new Archive(app, scope), undefined, persist, persist);
    return {engine, maps};
  }
  await fs.mkdir(join(root, ".obsidian"));
  for (const path of ["device.md", "remote.md", "same.md"]) {
    await fs.writeFile(join(root, path), "old");
    provider.file(rootId, path, "old");
  }
  const first = await start();
  await first.engine.apply(await first.engine.preview(false, signal), true, 30, signal, () => {});
  await fs.writeFile(join(root, "device.md"), "new");
  const originalTime = provider.child(rootId, "remote.md").metadata.modified;
  provider.file(rootId, "remote.md", "new").modified = originalTime;
  const restarted = await start();
  assert.equal(restarted.maps.remote.size, 3);
  const plan = await restarted.engine.preview(false, signal);
  assert.deepEqual(plan.steps.map(step => step.action), ["upload", "download", "skip"]);
  await restarted.engine.apply(plan, true, 30, signal, () => {});
  assert.equal(text(provider.child(rootId, "device.md").data), "new");
  assert.equal(await fs.readFile(join(root, "remote.md"), "utf8"), "new");
  const again = await start();
  const requests = t.mock.method(global, "fetch");
  const clean = await again.engine.preview(false, signal);
  assert.ok(clean.steps.every(step => step.action === "skip"));
  await again.engine.apply(clean, false, 30, signal, () => {});
  const endpoints = () => requests.mock.calls.map(c => new URL(c.arguments[0]).pathname);
  // The upload matched pCloud's checksum, so nothing is read back after a restart.
  assert.equal(restarted.maps.remote.has("device.md"), true);
  assert.deepEqual(endpoints(), ["/listfolder"]);
});

for (const fault of ["none", "edit", "move", "stage", "installed", "missing hash"]) {
  test("upload checks during apply with " + fault, async t => {
    const root = await fs.mkdtemp(join(tmpdir(), "clearsync-upload-"));
    t.after(() => fs.rm(root, { recursive: true, force: true }));
    const app = vaultApp(Object.assign(new FileSystemAdapter(), vaultAdapter(root)));
    const adapter = app.vault.adapter;
    await adapter.mkdir(".obsidian");
    await adapter.mkdir("notes");
    const path = "notes/file.md";
    await adapter.write(path, "original");
    const provider = new FakePcloud();
    const rootId = provider.folder(-1, "selected");
    const folder = provider.folder(rootId, "notes");
    provider.file(folder, "file.md", "original");
    const cache = new Map();
    const cloud = new Cloud({ region: "EU", account: "1", token: "mock-token" },
      { id: rootId, path: "/selected" }, undefined, undefined, cache);
    const archive = new Archive(app, "fixture:EU-1-" + rootId);
    const engine = new Engine(new Local(app), cloud, archive);
    const apply = async () => engine.apply(await engine.preview(false, signal), true, 30, signal, () => {});
    const calls = [];
    t.mock.method(global, "fetch", async (href, options) => {
      const op = new URL(href).pathname;
      calls.push(op);
      const response = await provider.fetch(href, options);
      if (op === "/uploadfile") {
        const stage = provider.child(folder, options.body.get("file").name);
        if (fault === "edit") provider.file(folder, "file.md", "parallel");
        if (fault === "move") provider.entries.get(folder).metadata.name = "moved";
        if (fault === "stage") provider.file(folder, stage.metadata.name, "tampered");
        if (fault === "missing hash") {
          const payload = await response.json();
          delete payload.metadata[0].hash;
          delete stage.metadata.hash;
          return new Response(JSON.stringify(payload));
        }
      }
      if (op === "/renamefile" && fault === "installed") provider.file(folder, "file.md", "tampered");
      return response;
    });
    await apply();
    const old = await archive.snapshot();
    calls.length = 0;
    await adapter.write(path, "new note");
    if (fault === "none" || fault === "missing hash") {
      await apply();
      assert.equal(text(provider.child(folder, "file.md").data), "new note");
      const downloads = calls.filter(op => op === "/getfilelink").length;
      if (fault === "none") {
        assert.equal(downloads, 1, "only download the old version for backup");
        assert.equal(calls.includes("/checksumfile"), false);
        const { metadata, data } = provider.child(folder, "file.md");
        assert.deepEqual(cache.get(path).version, {
          hash: provider.checksums(data).sha256, size: data.length, mtime: Date.parse(metadata.modified) });
      } else assert.ok(downloads >= 2, "missing metadata requires content verification");
    } else {
      await assert.rejects(apply());
      assert.ok(calls.includes("/uploadfile"));
      assert.equal(calls.includes("/renamefile"), fault === "installed");
      assert.deepEqual(await archive.snapshot(), old);
      if (fault !== "installed") assert.equal(text(provider.child(folder, "file.md").data),
        fault === "edit" ? "parallel" : "original");
    }
    const history = await archive.history();
    const backup = history.find(item => item.path === path && item.backup);
    assert.ok(backup);
    assert.equal(await adapter.read(await archive.restore(backup.backup, signal)), "original");
  });
}

const wrong = { sha1: "0".repeat(40), sha256: "0".repeat(64) };
for (const [name, { inline, requested, asked = 0, cached = false, error, after }] of Object.entries({
  "US fields": { inline: ({ sha1 }) => ({ sha1, md5: "0".repeat(32) }), cached: true },
  "uppercase SHA-1": { inline: ({ sha1 }) => ({ sha1: sha1.toUpperCase() }), cached: true },
  "a different SHA-1": { inline: sums => ({ ...sums, sha1: wrong.sha1 }), error: /failed verification/ },
  "a different SHA-256": { inline: sums => ({ ...sums, sha256: wrong.sha256 }), error: /failed verification/ },
  "no upload checksums": { inline: () => undefined, requested: sums => sums, asked: 2, cached: true },
  "malformed upload checksums": { inline: () => ({ sha1: 7, sha256: "abc" }), requested: sums => sums, asked: 2, cached: true },
  "a different requested checksum": { inline: () => undefined, requested: () => wrong, asked: 1, error: /failed verification/ },
  "a checksum request without checksums": { inline: () => undefined, requested: () => ({}), asked: 1 },
  "a failed checksum request": { inline: () => undefined, requested: () => ({ result: 5000 }), asked: 1 },
  "a cancelled checksum request": { inline: () => undefined, requested: "cancel", asked: 1, error: /cancelled/i },
  "other metadata in the checksum response": { inline: () => undefined, requested: sums => ({ ...sums, metadata: {} }), asked: 2 },
  "a modification time changed by the rename": { inline: sums => sums, after: "modified" },
})) {
  test("uploads with " + name, async t => {
    const root = await fs.mkdtemp(join(tmpdir(), "clearsync-checksum-"));
    t.after(() => fs.rm(root, { recursive: true, force: true }));
    const app = vaultApp(Object.assign(new FileSystemAdapter(), vaultAdapter(root)));
    await app.vault.adapter.mkdir(".obsidian");
    const provider = new FakePcloud();
    const folder = provider.folder(-1, "selected");
    const controller = new AbortController();
    const calls = [];
    t.mock.method(global, "fetch", async (href, options) => {
      const op = new URL(href).pathname;
      calls.push(op);
      const response = await provider.fetch(href, options);
      if (op === "/renamefile" && after === "modified") {
        provider.child(folder, options.body.get("toname")).metadata.modified = "Tue, 01 Dec 2026 12:00:00 +0000";
      }
      if (op !== "/uploadfile" && op !== "/checksumfile") return response;
      const payload = await response.json();
      if (op === "/uploadfile") {
        const sums = inline(payload.checksums[0]);
        if (sums) payload.checksums = [sums];
        else delete payload.checksums;
        return new Response(JSON.stringify(payload));
      }
      if (requested === "cancel") {
        controller.abort();
        throw new Error("aborted");
      }
      const { result, metadata, ...sums } = payload;
      return new Response(JSON.stringify({ result, metadata, ...requested(sums) }));
    });
    const cache = new Map();
    const cloud = new Cloud({ region: "EU", account: "1", token: "mock-token" }, { id: folder, path: "/selected" },
      undefined, undefined, cache);
    const archive = new Archive(app, "fixture:EU-1-" + folder);
    const engine = new Engine(new Local(app), cloud, archive);
    for (const path of ["a.md", "b.md"]) await app.vault.adapter.write(path, "text of " + path);
    const run = engine.apply(await engine.preview(false, signal), true, 30, controller.signal, () => {});
    if (error) await assert.rejects(run, error);
    else await run;
    const requests = () => calls.filter(op => op === "/checksumfile").length;
    // Uploads already in progress can each ask before the first answer arrives.
    if (asked === 1) assert.ok(requests() >= 1 && requests() <= 2);
    else assert.equal(requests(), asked);
    assert.equal(calls.includes("/renamefile"), !error, "a rejected upload never replaces the target");
    assert.equal((await archive.snapshot()).size, error ? 0 : 2);
    assert.equal(cache.size, cached ? 2 : 0);
    assert.equal(calls.includes("/getfilelink"), false);
    if (error) return;
    calls.length = 0;
    const next = await engine.preview(false, signal);
    assert.ok(next.steps.every(step => step.action === "skip"));
    assert.equal(calls.filter(op => op === "/getfilelink").length, cached ? 0 : 2);
    if (asked !== 1) return;
    await app.vault.adapter.write("c.md", "later upload");
    await engine.apply(await engine.preview(false, signal), true, 30, signal, () => {});
    assert.ok(calls.includes("/uploadfile"));
    assert.equal(requests(), 0, "a useless request is not repeated");
  });
}

test("apply reuses a copy of verified bytes and rejects a changed deletion target", async t => {
  const provider = new FakePcloud();
  const root = provider.folder(-1, "selected");
  const name = "note.md";
  provider.file(root, name, "old");
  const requests = t.mock.method(global, "fetch", provider.fetch.bind(provider));
  const cloud = new Cloud({ region: "EU", account: "1", token: "mock-token" }, { id: root, path: "/selected" });
  await cloud.scan(signal);
  cloud.beginApply();
  const expected = (await cloud.scan(signal)).get(name);
  const copy = await cloud.read(name, signal, true);
  copy[0] ^= 1;
  assert.equal(text(await cloud.read(name, signal)), "old");
  const downloads = () => requests.mock.calls.filter(c => new URL(c.arguments[0]).pathname === "/getfilelink").length;
  assert.equal(downloads(), 1);
  const modified = provider.child(root, name).metadata.modified;
  provider.file(root, name, "new").modified = modified;
  await assert.rejects(cloud.remove(name, expected, signal), /changed since planning/);
  assert.equal(provider.mutations, 0);
  assert.equal(text(await cloud.read(name, signal)), "new");
  assert.equal(downloads(), 2);
  cloud.endApply();
  assert.equal(text(await cloud.read(name, signal)), "new");
  assert.equal(downloads(), 3);
});

async function downloadFixture(t) {
  const root = await fs.mkdtemp(join(tmpdir(), "clearsync-download-"));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  const app = vaultApp(Object.assign(new FileSystemAdapter(), vaultAdapter(root)));
  await app.vault.adapter.mkdir(".obsidian");
  const provider = new FakePcloud();
  const folder = provider.folder(-1, "selected");
  let links = 0;
  t.mock.method(global, "fetch", (href, options) => {
    if (new URL(href).pathname === "/getfilelink") links++;
    return provider.fetch(href, options);
  });
  const cloud = new Cloud({ region: "EU", account: "1", token: "mock-token" }, { id: folder, path: "/selected" });
  const archive = new Archive(app, "fixture:EU-1-" + folder);
  const engine = new Engine(new Local(app), cloud, archive);
  return {
    adapter: app.vault.adapter, provider, folder, cloud, archive,
    async apply(abort = signal) {
      links = 0;
      await engine.apply(await engine.preview(false, signal), true, 30, abort, () => {});
      return links;
    },
    links: () => links,
    assertReleased() {
      assert.equal(cloud.active.size, 0);
      assert.equal(cloud.recent.size, 0);
      assert.equal(cloud.recentBytes, 0);
    },
  };
}

const large = fill => new Uint8Array(9 * 1024 * 1024).fill(fill);

test("a file above the shared buffer limit is downloaded once in preview and once during apply", async t => {
  const f = await downloadFixture(t);
  for (const fill of [1, 2]) {
    f.provider.file(f.folder, "large.bin", large(fill));
    assert.equal(await f.apply(), 2, fill === 1 ? "new file" : "replacement");
    assert.deepEqual(new Uint8Array(await f.adapter.readBinary("large.bin")), large(fill));
    f.assertReleased();
  }
  // Without a usable version, neither check may trust the retained contents.
  delete f.provider.file(f.folder, "large.bin", large(3)).hash;
  assert.ok(await f.apply() > 2);
  f.assertReleased();
});

test("more than 256 new files are each downloaded at most twice and buffers are released per file", async t => {
  const f = await downloadFixture(t);
  const count = 260;
  for (let i = 0; i < count; i++) f.provider.file(f.folder, `note-${i}.bin`, "note " + i);
  const sizes = [];
  const release = f.cloud.release.bind(f.cloud);
  f.cloud.release = path => {
    release(path);
    assert.ok(f.cloud.active.size <= 2, "only other files in progress stay in memory");
    assert.equal(f.cloud.active.has(path), false);
    assert.equal(f.cloud.recent.has(path), false);
    sizes.push(f.cloud.recent.size);
  };
  // The first 256 fit the shared limit. The other four need one more download.
  assert.equal(await f.apply(), count + 4);
  assert.equal(sizes.length, count);
  assert.equal(sizes.at(-1), 0);
  assert.equal(await f.adapter.read("note-259.bin"), "note 259");
  f.assertReleased();
});

for (const fault of ["remote edit", "cancellation"]) {
  test(`${fault} between checks of a large download preserves the local file and releases buffers`, async t => {
    const f = await downloadFixture(t);
    f.provider.file(f.folder, "large.bin", large(1));
    await f.apply();
    const baseline = await f.archive.snapshot();
    f.provider.file(f.folder, "large.bin", large(2));
    const controller = new AbortController();
    const backup = f.archive.backup.bind(f.archive);
    f.archive.backup = async (...args) => {
      const id = await backup(...args);
      assert.ok(f.cloud.active.has("large.bin"), "contents are retained between checks");
      if (fault === "cancellation") controller.abort();
      else f.provider.file(f.folder, "large.bin", large(4));
      return id;
    };
    await assert.rejects(f.apply(controller.signal), fault === "cancellation" ? /cancelled/ : /changed after planning/);
    assert.equal(f.links(), fault === "cancellation" ? 2 : 3);
    assert.deepEqual(new Uint8Array(await f.adapter.readBinary("large.bin")), large(1));
    assert.deepEqual(await f.archive.snapshot(), baseline);
    f.assertReleased();
  });
}
