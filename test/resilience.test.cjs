const vaultApp = require("./vault.cjs");
const {test} = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs/promises");
const {tmpdir} = require("node:os");
const {join} = require("node:path");
const {buildSync} = require("esbuild");
const {createHash} = require("node:crypto");

globalThis.crypto ??= require("node:crypto").webcrypto;
const {outputFiles} = buildSync({
  stdin: {
    contents: ["engine", "cloud", "local", "archive", "errors"].map(name => "export * from './" + name + "';").join("\n"),
    resolveDir: join(__dirname, "../src"),
  },
  bundle: true, platform: "browser", format: "cjs", write: false,
  define: {window: "globalThis"},
  external: ["obsidian", "fs"],
});
class FileSystemAdapter {}
const bundled = {exports: {}};
new Function("module", "exports", "require", outputFiles[0].text)(bundled, bundled.exports, id => {
  if (id === "obsidian") return {FileSystemAdapter, Platform: {isDesktop: true, isDesktopApp: true}};
  if (id === "fs") return {promises: fs};
  throw new Error("Unexpected import " + id);
});
const {Engine, Cloud, Local, Archive, DeferredEdit} = bundled.exports;
const signal = new AbortController().signal;
const text = bytes => new TextDecoder().decode(bytes);

function disk(root) {
  const abs = path => join(root, path);
  return Object.assign(new FileSystemAdapter(), {
    getBasePath: () => root,
    stat: async path => {
      try {
        const stat = await fs.stat(abs(path));
        return {type: stat.isDirectory() ? "folder" : "file", size: stat.size, mtime: stat.mtimeMs};
      } catch (error) {
        if (error.code === "ENOENT") return null;
        throw error;
      }
    },
    list: async path => {
      const entries = await fs.readdir(abs(path), {withFileTypes: true});
      const relative = entry => path ? path + "/" + entry.name : entry.name;
      return {files: entries.filter(e => !e.isDirectory()).map(relative),
        folders: entries.filter(e => e.isDirectory()).map(relative)};
    },
    exists: path => fs.access(abs(path)).then(() => true, () => false),
    mkdir: path => fs.mkdir(abs(path)),
    read: path => fs.readFile(abs(path), "utf8"),
    write: (path, data) => fs.writeFile(abs(path), data),
    readBinary: async path => Uint8Array.from(await fs.readFile(abs(path))).buffer,
    writeBinary: (path, data) => fs.writeFile(abs(path), new Uint8Array(data)),
    rename: (source, target) => fs.rename(abs(source), abs(target)),
    remove: path => fs.unlink(abs(path)),
    rmdir: (path, recursive) => fs.rm(abs(path), {recursive}),
  });
}

class Provider {
  entries = new Map();
  nextId = 1;
  tick = 0;
  mutations = 0;
  beforeRequest = async () => {};

  folder(parentfolderid, name) {
    const folderid = this.nextId++;
    this.entries.set(folderid, {metadata: {folderid, parentfolderid, name, isfolder: true}});
    return folderid;
  }

  root = this.folder(-1, "fixture");

  child(parent, name) {
    return [...this.entries.values()].find(({metadata}) => metadata.parentfolderid === parent && metadata.name === name);
  }

  file(parentfolderid, name, contents) {
    const data = typeof contents === "string" ? new TextEncoder().encode(contents) : contents;
    const fileid = this.child(parentfolderid, name)?.metadata.fileid ?? this.nextId++;
    const metadata = {fileid, parentfolderid, name, isfolder: false, size: data.length,
      modified: new Date(1700000000000 + 1000 * this.tick++).toUTCString(),
      hash: BigInt("0x" + createHash("sha256").update(data).digest("hex").slice(0, 16)).toString()};
    this.entries.set(fileid, {metadata, data});
    return metadata;
  }

  listing(folder, recursive) {
    return {...folder, contents: [...this.entries.values()]
      .filter(({metadata}) => metadata.parentfolderid === folder.folderid)
      .map(({metadata}) => recursive && metadata.isfolder ? this.listing(metadata, true) : metadata)};
  }

  async fetch(href, options) {
    const url = new URL(href);
    await this.beforeRequest(url, options);
    if (url.hostname === "c12.pcloud.com") {
      const file = this.entries.get(Number(url.pathname.slice(1)));
      return new Response(file?.data, {status: file ? 200 : 404});
    }
    assert.equal(url.hostname, "eapi.pcloud.com");
    const fields = options.body;
    assert.equal(fields.get("access_token"), "synthetic-token");
    const parent = Number(fields.get("folderid"));
    const id = Number(fields.get("fileid"));
    const file = this.entries.get(id);
    const response = fields => Response.json({result: 0, ...fields});
    switch (url.pathname) {
      case "/listfolder":
        return response({metadata: this.listing(this.entries.get(parent).metadata, fields.get("recursive") === "1")});
      case "/stat":
        return response({metadata: file?.metadata});
      case "/getfilelink":
        return response({hosts: ["c12.pcloud.com"], path: "/" + id});
      case "/createfolder":
        this.mutations++;
        return response({metadata: this.entries.get(this.folder(parent, fields.get("name"))).metadata});
      case "/uploadfile": {
        this.mutations++;
        const part = fields.get("file");
        return response({metadata: [this.file(parent, part.name, new Uint8Array(await part.arrayBuffer()))]});
      }
      case "/renamefile": {
        this.mutations++;
        const folderid = Number(fields.get("tofolderid"));
        const name = fields.get("toname");
        const replaced = this.child(folderid, name);
        if (replaced) this.entries.delete(replaced.metadata.fileid);
        Object.assign(file.metadata, {parentfolderid: folderid, name});
        return response({metadata: {...file.metadata, deletedfileid: replaced?.metadata.fileid}});
      }
      case "/deletefile":
        this.mutations++;
        this.entries.delete(id);
        return response({metadata: file.metadata});
      default:
        throw new Error("Unexpected endpoint " + url.pathname);
    }
  }

  content(name) {
    return text(this.child(this.root, name)?.data ?? new Uint8Array());
  }
}

async function fixture(t) {
  const root = await fs.mkdtemp(join(tmpdir(), "clearsync-resilience-"));
  t.after(() => fs.rm(root, {recursive: true, force: true}));
  const adapter = disk(root);
  await adapter.mkdir(".obsidian");
  const app = vaultApp(adapter);
  const provider = new Provider();
  const originalFetch = global.fetch;
  global.fetch = provider.fetch.bind(provider);
  t.after(() => { global.fetch = originalFetch; });
  const scope = "resilience:" + root;
  const start = () => {
    const archive = new Archive(app, scope);
    const local = new Local(app);
    const cloud = new Cloud({region: "EU", account: "1", token: "synthetic-token"}, {id: provider.root, path: "/fixture"});
    const engine = new Engine(local, cloud, archive);
    const preview = () => engine.preview(false, signal);
    const apply = (plan, confirmed = false, life = signal, progress = () => {}) =>
      engine.apply(plan, confirmed, 30, life, progress);
    return {archive, local, cloud, engine, preview, apply};
  };
  const sync = async files => {
    for (const [name, content] of Object.entries(files)) {
      await adapter.write(name, content);
      provider.file(provider.root, name, content);
    }
    const run = start();
    await run.apply(await run.preview(), true);
    return run;
  };
  return {adapter, provider, start, sync};
}

test("a cancelled run commits only completed paths and a fresh engine resumes", async t => {
  const {adapter, provider, start, sync} = await fixture(t);
  const run = await sync({"a.md": "old a", "b.md": "old b"});
  const initial = await run.archive.snapshot();
  await adapter.write("a.md", "new a");
  await adapter.write("b.md", "new b");
  const plan = await run.preview();
  const cancel = new AbortController();
  provider.beforeRequest = async (url, options) => {
    // Keep the parallel upload of b.md in flight until the run is cancelled.
    if (url.pathname !== "/uploadfile" || await options.body.get("file").text() !== "new b") return;
    while (!cancel.signal.aborted) await new Promise(resolve => setTimeout(resolve, 2));
    throw new Error("aborted");
  };
  await assert.rejects(run.apply(plan, false, cancel.signal, progress => {
    if (progress.done === 1) cancel.abort();
  }), /cancelled/i);
  assert.equal(provider.content("a.md"), "new a");
  assert.equal(provider.content("b.md"), "old b");
  provider.beforeRequest = async () => {};
  const restarted = start();
  const partial = await restarted.archive.snapshot();
  assert.notEqual(partial.get("a.md").hash, initial.get("a.md").hash);
  assert.deepEqual(partial.get("b.md"), initial.get("b.md"));
  const backup = (await restarted.archive.history()).find(e => e.path === "a.md" && e.backup);
  assert.equal(await restarted.archive.previewText(backup.backup), "old a");
  await assert.rejects(restarted.apply(plan), /fresh sync preview/i);
  const retry = await restarted.preview();
  assert.deepEqual(retry.steps.map(step => step.action), ["skip", "upload"]);
  await restarted.apply(retry);
  assert.equal(provider.content("b.md"), "new b");
});

test("an upload transport failure retains the remote version and verified backup", async t => {
  const {adapter, provider, start, sync} = await fixture(t);
  const run = await sync({"note.md": "original"});
  const initial = await run.archive.snapshot();
  await adapter.write("note.md", "local edit");
  const plan = await run.preview();
  provider.beforeRequest = async url => {
    if (url.pathname === "/uploadfile") throw new Error("fixture connection reset");
  };
  await assert.rejects(run.apply(plan));
  assert.equal(provider.content("note.md"), "original");
  assert.equal(await adapter.read("note.md"), "local edit");
  assert.deepEqual(await run.archive.snapshot(), initial);
  const failed = (await run.archive.history()).find(e => e.outcome === "failed");
  assert.equal(await run.archive.previewText(failed.backup), "original");
  provider.beforeRequest = async () => {};
  const restarted = start();
  await restarted.apply(await restarted.preview());
  assert.equal(provider.content("note.md"), "local edit");
});

test("backup capacity and an interrupted disk write prevent replacing the original", async t => {
  const {adapter, provider, sync} = await fixture(t);
  const run = await sync({"note.md": "original"});
  const initial = await run.archive.snapshot();
  const retained = await run.archive.backup("prior.md", new TextEncoder().encode("prior"), "fixture");
  provider.file(provider.root, "note.md", "remote edit");
  const stat = adapter.stat;
  adapter.stat = async path => path.endsWith(retained + "/data")
    ? {type: "file", size: 1024 * 1024 * 1024, mtime: 0} : stat(path);
  await assert.rejects(run.apply(await run.preview()), /storage limit/i);
  adapter.stat = stat;
  assert.equal(await adapter.read("note.md"), "original");
  assert.deepEqual(await run.archive.snapshot(), initial);
  assert.equal(await run.archive.previewText(retained), "prior");

  const writeBinary = adapter.writeBinary;
  adapter.writeBinary = async (path, data) => {
    if (path.includes("/pending-") && path.endsWith("/data")) {
      await writeBinary(path, data.slice(0, 1));
      throw Object.assign(new Error("No space left on device"), {code: "ENOSPC"});
    }
    return writeBinary(path, data);
  };
  await assert.rejects(run.apply(await run.preview()), /No space left/i);
  adapter.writeBinary = writeBinary;
  assert.equal(await adapter.read("note.md"), "original");
  assert.deepEqual(await run.archive.snapshot(), initial);
  assert.equal((await run.archive.history()).filter(e => e.backup).length, 1);
  await run.apply(await run.preview());
  assert.equal(await adapter.read("note.md"), "remote edit");
  const saved = (await run.archive.history()).find(e => e.path === "note.md" && e.outcome === "download");
  assert.equal(await run.archive.previewText(saved.backup), "original");
});

test("external source and target changes after backup are rejected before overwrite", async t => {
  const {adapter, provider, start, sync} = await fixture(t);
  const initialRun = await sync({"note.md": "original"});
  const initial = await initialRun.archive.snapshot();
  await adapter.write("note.md", "first edit");
  const sourceRun = start();
  const sourceBackup = sourceRun.archive.backup.bind(sourceRun.archive);
  sourceRun.archive.backup = async (...args) => {
    const id = await sourceBackup(...args);
    await adapter.write("note.md", "second edit");
    return id;
  };
  await assert.rejects(sourceRun.apply(await sourceRun.preview()), /changed/i);
  assert.equal(provider.content("note.md"), "original");
  assert.equal(await adapter.read("note.md"), "second edit");
  assert.deepEqual(await sourceRun.archive.snapshot(), initial);

  const targetRun = start();
  const targetBackup = targetRun.archive.backup.bind(targetRun.archive);
  targetRun.archive.backup = async (...args) => {
    const id = await targetBackup(...args);
    provider.file(provider.root, "note.md", "external edit");
    return id;
  };
  await assert.rejects(targetRun.apply(await targetRun.preview()), /changed/i);
  assert.equal(provider.content("note.md"), "external edit");
  assert.equal(await adapter.read("note.md"), "second edit");
  assert.deepEqual(await targetRun.archive.snapshot(), initial);
  const pending = await start().preview();
  assert.equal(pending.steps[0].conflict, true);
});

test("a local target edited during staging is preserved and its stage is cleaned", async t => {
  const {adapter, provider, sync} = await fixture(t);
  const run = await sync({"note.md": "original"});
  const initial = await run.archive.snapshot();
  provider.file(provider.root, "note.md", "cloud edit");
  const write = adapter.writeBinary;
  adapter.writeBinary = async (path, data) => {
    await write(path, data);
    if (path.startsWith(".clearsync-stage-")) await adapter.write("note.md", "external local edit");
  };
  assert.equal(await run.apply(await run.preview()), 1);
  assert.ok((await run.archive.history()).some(entry => entry.path === "note.md" && entry.outcome === "deferred"));
  assert.equal(await adapter.read("note.md"), "external local edit");
  assert.equal(provider.content("note.md"), "cloud edit");
  assert.deepEqual(await run.archive.snapshot(), initial);
  assert.deepEqual((await adapter.list("")).files, ["note.md"]);
});

test("moves are new paths plus verified deletes and mass deletion requires review", async t => {
  const {adapter, provider, sync} = await fixture(t);
  const run = await sync({"a.md": "a", "b.md": "b", "c.md": "c", "d.md": "d"});
  await adapter.mkdir("moved");
  await adapter.rename("a.md", "moved/a.md");
  const move = await run.preview();
  assert.deepEqual(move.steps.filter(s => s.action !== "skip").map(s => [s.path, s.action]), [
    ["a.md", "delete-remote"], ["moved/a.md", "upload"],
  ]);
  await run.apply(move);
  assert.equal(provider.child(provider.root, "a.md"), undefined);
  const folder = provider.child(provider.root, "moved").metadata.folderid;
  assert.equal(text(provider.child(folder, "a.md").data), "a");
  const movedBackup = (await run.archive.history()).find(e => e.path === "a.md" && e.outcome === "delete-remote");
  assert.equal(await run.archive.previewText(movedBackup.backup), "a");
  await adapter.remove("b.md");
  await adapter.remove("c.md");
  const mass = await run.preview();
  assert.equal(mass.large, true);
  const mutations = provider.mutations;
  await assert.rejects(run.apply(mass), /confirmation/i);
  assert.equal(provider.mutations, mutations);
  assert.equal(provider.content("b.md"), "b");
  assert.equal(provider.content("c.md"), "c");
  await run.apply(mass, true);
  assert.equal(provider.child(provider.root, "b.md"), undefined);
  assert.equal(provider.child(provider.root, "c.md"), undefined);
  for (const name of ["b.md", "c.md"]) {
    const item = (await run.archive.history()).find(e => e.path === name && e.outcome === "delete-remote");
    assert.equal(await run.archive.previewText(item.backup), name[0]);
  }
});

test("restart after an interrupted state commit reconciles content and restores the unrecorded backup", async t => {
  const {adapter, provider, start, sync} = await fixture(t);
  const run = await sync({"note.md": "original"});
  const initial = await run.archive.snapshot();
  provider.file(provider.root, "note.md", "new version");
  const rename = adapter.rename;
  adapter.rename = async (source, destination) => {
    if (/\/state-\d+\.json$/.test(destination)) throw new Error("fixture state commit interrupted");
    return rename(source, destination);
  };
  await assert.rejects(run.apply(await run.preview()), /state commit interrupted/);
  adapter.rename = rename;
  assert.equal(await adapter.read("note.md"), "new version");
  assert.deepEqual(await run.archive.snapshot(), initial);
  const restarted = start();
  const orphan = (await restarted.archive.history()).find(e => e.outcome === "Backup created");
  assert.equal(await restarted.archive.previewText(orphan.backup), "original");
  const fresh = await restarted.preview();
  assert.equal(fresh.steps[0].action, "skip");
  await restarted.apply(fresh);
  assert.notEqual((await restarted.archive.snapshot()).get("note.md").hash, initial.get("note.md").hash);
  const recovered = await restarted.archive.restore(orphan.backup, signal);
  assert.notEqual(recovered, "note.md");
  assert.equal(await adapter.read(recovered), "original");
  assert.equal(await adapter.read("note.md"), "new version");
});

test("replacement interrupted with a missing target cannot propagate a remote deletion", async t => {
  const {adapter, provider, start, sync} = await fixture(t);
  const run = await sync({"note.txt": "original"});
  const baseline = await run.archive.snapshot();
  provider.file(provider.root, "note.txt", "cloud edit");
  const rename = adapter.rename;
  adapter.rename = async (from, to) => {
    if (to === "note.txt") throw new Error("storage unavailable");
    return rename(from, to);
  };
  await assert.rejects(run.apply(await run.preview()));
  assert.equal(await adapter.exists("note.txt"), false);
  const backup = (await run.archive.history()).find(entry => entry.backup);
  assert.equal(await run.archive.previewText(backup.backup), "original");
  assert.deepEqual(await run.archive.snapshot(), baseline);
  await assert.rejects(start().preview());
  adapter.rename = rename;
  // The other device undid its edit while this device was offline.
  provider.file(provider.root, "note.txt", "original");
  const next = start();
  const plan = await next.preview();
  assert.deepEqual(plan.steps.map(step => step.action), ["skip"]);
  assert.equal(await adapter.read("note.txt"), "original");
  assert.equal(provider.content("note.txt"), "original");
  assert.deepEqual((await adapter.list("")).files, ["note.txt"]);
});

test("a missing record and orphaned original block deletion planning", async t => {
  const {adapter, provider, start, sync} = await fixture(t);
  await sync({"note.md": "original"});
  const aside = ".clearsync-old-" + crypto.randomUUID();
  await adapter.rename("note.md", aside);
  await assert.rejects(start().preview(), /recovery|replacement|interrupted/i);
  assert.equal(await adapter.read(aside), "original");
  assert.equal(provider.content("note.md"), "original");
});

const until = async condition => { while (!condition()) await new Promise(resolve => setTimeout(resolve, 1)); };
const names = (prefix, count) => Array.from({length: count}, (_, i) => `${prefix}${i}.bin`);
const uploadText = async (url, options) =>
  url.pathname === "/uploadfile" ? options.body.get("file").text() : undefined;

test("a failed transfer lets parallel files finish and be recorded but starts nothing new", async t => {
  const {adapter, provider, start, sync} = await fixture(t);
  const files = names("f", 6);
  const run = await sync(Object.fromEntries(files.map(name => [name, "old " + name])));
  for (const name of files) await adapter.write(name, "new " + name);
  const initial = await run.archive.snapshot();
  const uploads = new Set();
  let failed = false;
  provider.beforeRequest = async (url, options) => {
    const content = await uploadText(url, options);
    if (!content) return;
    uploads.add(content);
    await until(() => uploads.size === 3);
    if (content === "new f1.bin") { failed = true; throw new Error("fixture reset"); }
    await until(() => failed);
    await new Promise(resolve => setTimeout(resolve, 20));
  };
  const progress = [];
  await assert.rejects(run.apply(await run.preview(), false, signal, p => progress.push(p.done)), /transport/);
  assert.equal(uploads.size, 3);
  assert.deepEqual(progress, [0, 0, 0, 1, 2]);
  const saved = await run.archive.snapshot();
  for (const [i, name] of files.entries()) {
    const done = i === 0 || i === 2;
    assert.equal(provider.content(name), (done ? "new " : "old ") + name);
    assert.equal(saved.get(name).hash === initial.get(name).hash, !done);
  }
  provider.beforeRequest = async () => {};
  const restarted = start();
  await restarted.apply(await restarted.preview());
  for (const name of files) assert.equal(provider.content(name), "new " + name);
});

test("conflicts wait for every independent change", async t => {
  const {adapter, provider, sync} = await fixture(t);
  const run = await sync({"a.bin": "old", "b.bin": "old", "c.bin": "old"});
  await adapter.write("a.bin", "conflict local");
  provider.file(provider.root, "a.bin", "conflict remote");
  await adapter.write("b.bin", "new b");
  await adapter.write("c.bin", "new c");
  const order = [];
  provider.beforeRequest = async (url, options) => {
    const content = await uploadText(url, options);
    if (!content) return;
    order.push(content);
    if (content === "new c") await new Promise(resolve => setTimeout(resolve, 40));
  };
  const plan = await run.preview();
  assert.equal(plan.steps.find(step => step.path === "a.bin").action, "upload");
  await run.apply(plan, true, signal, p => { if (p.path === "a.bin") assert.ok(p.done >= 2); });
  assert.deepEqual(order.slice(0, 2).sort(), ["new b", "new c"]);
  assert.equal(order[2], "conflict local");
});

test("parallel uploads create a shared new folder once", async t => {
  const {adapter, provider, sync} = await fixture(t);
  const run = await sync({});
  await adapter.mkdir("new");
  await adapter.mkdir("new/deep");
  for (const name of names("new/deep/f", 3)) await adapter.write(name, name);
  const created = [];
  provider.beforeRequest = async (url, options) => {
    if (url.pathname === "/createfolder") created.push(options.body.get("name"));
    await new Promise(resolve => setTimeout(resolve, 2));
  };
  await run.apply(await run.preview());
  assert.deepEqual(created, ["new", "deep"]);
  const folder = provider.child(provider.child(provider.root, "new").metadata.folderid, "deep").metadata.folderid;
  for (const name of names("f", 3)) assert.equal(text(provider.child(folder, name).data), "new/deep/" + name);
});

test("parallel backups cannot pass the storage limit together", async t => {
  const {adapter, provider, sync} = await fixture(t);
  const files = names("f", 3);
  const run = await sync(Object.fromEntries(files.map(name => [name, "old!"])));
  const retained = await run.archive.backup("prior.md", new TextEncoder().encode("prior"), "fixture");
  for (const name of files) provider.file(provider.root, name, "remote " + name);
  const stat = adapter.stat;
  // Leave room for one 4-byte backup.
  adapter.stat = async path => path.endsWith(retained + "/data")
    ? {type: "file", size: 1024 * 1024 * 1024 - 6, mtime: 0} : stat(path);
  await assert.rejects(run.apply(await run.preview()), /storage limit/i);
  adapter.stat = stat;
  const contents = await Promise.all(files.map(name => adapter.read(name)));
  assert.equal(contents.filter(content => content !== "old!").length, 1);
  assert.equal((await run.archive.history()).filter(e => e.backup).length, 2);
});

test("a source that changes while waiting for another local replacement is checked again", async t => {
  const {adapter, provider, sync} = await fixture(t);
  const run = await sync({});
  provider.file(provider.root, "a.bin", "remote a");
  provider.file(provider.root, "b.bin", "remote b");
  const plan = await run.preview();
  const write = run.local.write.bind(run.local);
  const writes = [];
  run.local.write = async (path, ...rest) => {
    writes.push(path);
    if (writes.length === 1) {
      await new Promise(resolve => setTimeout(resolve, 150));
      // The other file has passed its own check and is waiting for this one.
      const other = path === "a.bin" ? "b.bin" : "a.bin";
      provider.file(provider.root, other, "edited meanwhile");
      await new Promise(resolve => setTimeout(resolve, 200));
    }
    return write(path, ...rest);
  };
  await assert.rejects(run.apply(plan), /changed after planning/);
  assert.equal(writes.length, 1, "the stale contents never reach the vault");
  const [first] = writes;
  assert.equal(await adapter.read(first), "remote " + first[0]);
  assert.deepEqual([...(await run.archive.snapshot()).keys()], [first]);
});

test("one deferred editor change does not hold back parallel files", async t => {
  const {adapter, provider, sync} = await fixture(t);
  const files = names("f", 5);
  const run = await sync(Object.fromEntries(files.map(name => [name, "old"])));
  for (const name of files) provider.file(provider.root, name, "new " + name);
  const check = run.local.checkEdits.bind(run.local);
  run.local.checkEdits = (path, data) => {
    if (path === "f1.bin") throw new DeferredEdit();
    return check(path, data);
  };
  assert.equal(await run.apply(await run.preview(), true), 1);
  for (const name of files) assert.equal(await adapter.read(name), name === "f1.bin" ? "old" : "new " + name);
});

test("a crash at any point of a parallel run can be resumed without losing a change", async t => {
  const expected = {"up0.bin": "local 0", "up1.bin": "local 1", "down0.bin": "remote 0", "down1.md": "remote 1",
    "new-up.bin": "created here", "new-down.md": "created there"};
  let crashes = 0;
  for (let point = 1, finished = false; !finished; point += 4) {
    await t.test("crash at change " + point, async t => {
      const {adapter, provider, start, sync} = await fixture(t);
      const run = await sync({"up0.bin": "old", "up1.bin": "old", "down0.bin": "old", "down1.md": "old",
        "gone-here.bin": "old", "gone-there.bin": "old"});
      for (const name of ["up0.bin", "up1.bin", "new-up.bin"]) await adapter.write(name, expected[name]);
      for (const name of ["down0.bin", "down1.md", "new-down.md"]) provider.file(provider.root, name, expected[name]);
      await adapter.remove("gone-here.bin");
      provider.entries.delete(provider.child(provider.root, "gone-there.bin").metadata.fileid);
      const plan = await run.preview();

      // After the chosen change, no write reaches the disk or pCloud.
      const original = {...adapter};
      let changes = 0;
      const count = () => { if (++changes > point) throw new Error("crashed"); };
      for (const key of ["write", "writeBinary", "rename", "remove", "mkdir", "rmdir"]) {
        adapter[key] = async (...args) => { count(); return original[key](...args); };
      }
      provider.beforeRequest = async url => {
        if (["/uploadfile", "/renamefile", "/deletefile"].includes(url.pathname)) count();
      };
      await run.apply(plan, true).then(() => { finished = true; }, () => { crashes++; });
      Object.assign(adapter, original);
      provider.beforeRequest = async () => {};

      const restarted = start();
      await restarted.apply(await restarted.preview(), true);
      const remaining = await restarted.preview();
      assert.deepEqual(remaining.steps.map(step => [step.path, step.action]),
        Object.keys(expected).sort().map(name => [name, "skip"]));
      for (const [name, content] of Object.entries(expected)) {
        assert.equal(await adapter.read(name), content);
        assert.equal(provider.content(name), content);
      }
    });
  }
  assert.ok(crashes > 10);
});
