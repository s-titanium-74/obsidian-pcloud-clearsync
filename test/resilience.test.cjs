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
    contents: ["engine", "cloud", "local", "archive"].map(name => "export * from './" + name + "';").join("\n"),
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
const {Engine, Cloud, Local, Archive} = bundled.exports;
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
  await assert.rejects(run.apply(plan, false, cancel.signal, progress => {
    if (progress.done === 1) cancel.abort();
  }), /cancelled/i);
  assert.equal(provider.content("a.md"), "new a");
  assert.equal(provider.content("b.md"), "old b");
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
