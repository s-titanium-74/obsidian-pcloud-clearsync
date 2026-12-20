// Compare real sync implementations using disposable vaults and deterministic mock pCloud.
// Usage: node scripts/benchmark.cjs [baseline revision] [trial count] [latency ms] [folder count]
const assert = require("node:assert/strict");
const { execFileSync } = require("node:child_process");
const { createHash } = require("node:crypto");
const { existsSync } = require("node:fs");
const fs = require("node:fs/promises");
const { tmpdir } = require("node:os");
const { join, resolve } = require("node:path");
const { performance } = require("node:perf_hooks");
const { setTimeout: delay } = require("node:timers/promises");
const { buildSync } = require("esbuild");

const project = resolve(__dirname, "..");
const signal = new AbortController().signal;
const bytes = value => new TextEncoder().encode(value);
const trialCount = Number(process.argv[3] ?? 3);
const latency = Number(process.argv[4] ?? 2);
const baseline = process.argv[2] ?? "dbede4b";
const folderCount = Number(process.argv[5] ?? 5);
const fileCount = 100;
assert.ok(Number.isSafeInteger(trialCount) && trialCount > 0, "Trial count must be a positive integer");
assert.ok(Number.isFinite(latency) && latency >= 0, "Latency must be nonnegative");
assert.ok(Number.isSafeInteger(folderCount) && folderCount >= 1 && folderCount <= fileCount,
  "Folder count must be an integer between 1 and 100");

class FileSystemAdapter {}

function load(src) {
  const modules = ["engine", "cloud", "local", "archive"];
  if (existsSync(join(src, "scan-cache.ts"))) modules.push("scan-cache");
  const { outputFiles } = buildSync({
    stdin: {
      contents: modules.map(name => "export * from './" + name + "';").join("\n"),
      resolveDir: src,
    },
    bundle: true, platform: "browser", format: "cjs", write: false,
    external: ["obsidian", "fs"], define: { window: "globalThis" },
  });
  const fixture = { exports: {} };
  new Function("module", "exports", "require", outputFiles[0].text)(fixture, fixture.exports, id => {
    if (id === "obsidian") return { FileSystemAdapter, Platform: { isDesktop: true, isDesktopApp: true } };
    if (id === "fs") return { promises: fs };
    throw new Error("Unexpected module: " + id);
  });
  return fixture.exports;
}

function vaultAdapter(root, counters) {
  const absolute = path => join(root, path);
  return {
    getBasePath: () => root,
    async stat(path) {
      try {
        const stat = await fs.stat(absolute(path));
        return { type: stat.isDirectory() ? "folder" : "file", size: stat.size, mtime: stat.mtimeMs, ctime: stat.ctimeMs };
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
    readBinary: async path => {
      const data = await fs.readFile(absolute(path));
      if (!path.startsWith(".obsidian/")) {
        counters.localReads++;
        counters.localBytes += data.length;
      }
      return Uint8Array.from(data).buffer;
    },
    writeBinary: (path, data) => fs.writeFile(absolute(path), new Uint8Array(data)),
    rename: (source, destination) => fs.rename(absolute(source), absolute(destination)),
    remove: path => fs.unlink(absolute(path)),
    rmdir: (path, recursive) => fs.rm(absolute(path), { recursive }),
  };
}

class FakePcloud {
  entries = new Map();
  nextId = 1;
  mutations = 0;
  modified = Date.UTC(2020, 0, 1);

  constructor(counters, latency) {
    this.counters = counters;
    this.latency = latency;
  }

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
      modified: new Date(this.modified += 1000).toUTCString(),
      hash: createHash("sha256").update(data).digest().readUInt32BE(),
    };
    this.entries.set(fileid, { metadata, data });
    return metadata;
  }

  child(parent, name) {
    return [...this.entries.values()].find(entry => entry.metadata.parentfolderid === parent && entry.metadata.name === name);
  }

  listing(folder, recursive) {
    const contents = [...this.entries.values()]
      .filter(entry => entry.metadata.parentfolderid === folder.folderid)
      .map(({ metadata }) => recursive && metadata.isfolder ? this.listing(metadata, true) : metadata);
    return { ...folder, contents };
  }

  async fetch(href, options) {
    const url = new URL(href);
    this.counters.requests++;
    if (this.latency) await delay(this.latency);
    assert.equal(options.redirect, "error");
    if (url.hostname === "c12.pcloud.com") {
      assert.equal(options.credentials, "omit");
      const file = this.entries.get(Number(url.pathname.slice(1)));
      this.counters.downloads++;
      this.counters.downloadBytes += file.data.length;
      return new Response(file.data);
    }
    assert.equal(url.hostname, "eapi.pcloud.com");
    const fields = options.body;
    assert.equal(fields.get("access_token"), "mock-token");
    const response = value => {
      const json = JSON.stringify({ result: 0, ...value });
      this.counters.metadataBytes += Buffer.byteLength(json);
      return new Response(json);
    };
    const folderid = Number(fields.get("folderid"));
    const fileid = Number(fields.get("fileid"));
    const file = this.entries.get(fileid);

    switch (url.pathname) {
      case "/listfolder": {
        this.counters.listRequests++;
        const recursive = fields.get("recursive") === "1";
        if (recursive) this.counters.recursiveListRequests++;
        const folder = this.entries.get(folderid);
        if (!folder?.metadata.isfolder) return response({ result: 2005 });
        return response({ metadata: this.listing(folder.metadata, recursive) });
      }
      case "/getfilelink": return response({ hosts: ["c12.pcloud.com"], path: "/" + fileid });
      case "/stat": return response({ metadata: file.metadata });
      case "/createfolder": {
        this.mutations++;
        return response({ metadata: this.entries.get(this.folder(folderid, fields.get("name"))).metadata });
      }
      case "/uploadfile": {
        this.mutations++;
        const part = fields.get("file");
        this.counters.uploadBytes += part.size;
        const metadata = this.file(folderid, part.name, new Uint8Array(await part.arrayBuffer()));
        return response({ metadata: [metadata] });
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

const paths = Array.from({ length: fileCount }, (_, index) =>
  "folder-" + String(Math.floor(index * folderCount / fileCount)).padStart(String(folderCount - 1).length, "0") +
    "/note-" + String(index).padStart(3, "0") + ".md");
const changedPath = paths[0];
const initial = new Map(paths.map(path => [
  path, Buffer.from(("# " + path + "\nA deterministic Markdown fixture.\n").repeat(100)),
]));
const edited = Buffer.concat([initial.get(changedPath), Buffer.from("\nEdited locally.\n")]);
const metricNames = [
  "requests", "listRequests", "recursiveListRequests", "downloads", "downloadBytes",
  "metadataBytes", "uploadBytes", "localReads", "localBytes",
];

async function trial(implementation, temp) {
  const { Engine, Cloud, Local, Archive, loadScans, saveScans } = implementation;
  const root = await fs.mkdtemp(join(temp, "vault-"));
  const counters = Object.fromEntries(metricNames.map(key => [key, 0]));
  // Keep only serialized values on the device across app restarts.
  const storage = new Map();
  const createApp = () => ({
    ...require("../test/vault.cjs")(Object.assign(new FileSystemAdapter(), vaultAdapter(root, counters))),
    loadLocalStorage: key => storage.has(key) ? JSON.parse(storage.get(key)) : null,
    saveLocalStorage: (key, value) => {
      if (value === null) storage.delete(key);
      else storage.set(key, JSON.stringify(value));
    },
  });
  let app = createApp();
  const provider = new FakePcloud(counters, latency);
  const rootId = provider.folder(-1, "selected");
  const folders = new Map();
  const expected = new Map(initial);
  const session = { region: "EU", account: "1", token: "mock-token" };
  const remoteRoot = { id: rootId, path: "/selected" };
  const scope = "benchmark-app:EU-1-" + rootId;
  let scans;
  const originalFetch = global.fetch;
  global.fetch = provider.fetch.bind(provider);
  try {
    const adapter = app.vault.adapter;
    await adapter.mkdir(".obsidian");
    for (const [path, data] of expected) {
      const [folder, name] = path.split("/");
      if (!folders.has(folder)) {
        await adapter.mkdir(folder);
        folders.set(folder, provider.folder(rootId, folder));
      }
      provider.file(folders.get(folder), name, data);
      await adapter.writeBinary(path, data);
      const timestamp = new Date("2020-01-01T00:00:00Z");
      await fs.utimes(join(root, path), timestamp, timestamp);
    }

    const results = [];
    for (const phase of ["cold", "warm", "restart unchanged", "one local edit"]) {
      if (phase === "one local edit") {
        await app.vault.adapter.writeBinary(changedPath, edited);
        const timestamp = new Date("2020-01-02T00:00:00Z");
        await fs.utimes(join(root, changedPath), timestamp, timestamp);
        expected.set(changedPath, edited);
      }
      for (const key of metricNames) counters[key] = 0;
      const beforeMutations = provider.mutations;
      const started = performance.now();
      // Cold start and restart use a new in-memory scan state. A restart retains the device's
      // serialized storage, vault contents, and pCloud contents. Loading the persisted scans is timed.
      if (phase === "restart unchanged") {
        scans = undefined;
        app = createApp();
      }
      if (!scans) {
        scans = loadScans ? await loadScans(app, scope) : { scope, local: new Map(), remote: new Map() };
      }
      const archive = new Archive(app, scope);
      const local = new Local(app, undefined, scans.local);
      const remote = new Cloud(session, remoteRoot, undefined, undefined, scans.remote);
      const persist = saveScans ? syncSignal => saveScans(app, scans, syncSignal) : undefined;
      const engine = new Engine(local, remote, archive, undefined, persist, persist);
      const plan = await engine.preview(false, signal);
      const previewMs = performance.now() - started;
      assert.deepEqual(plan.steps.map(step => [step.path, step.action]), paths.map(path => [
        path, phase === "one local edit" && path === changedPath ? "upload" : "skip",
      ]));
      assert.ok(plan.steps.every(step => !step.conflict));
      const applyStarted = performance.now();
      await engine.apply(plan, true, 30, signal, () => {});
      const applyMs = performance.now() - applyStarted;
      results.push({ phase, previewMs, applyMs, totalMs: performance.now() - started, ...counters });

      if (phase === "restart unchanged") {
        if (loadScans) {
          assert.ok(storage.size > 0, "The persistent cache must have been saved to device storage");
          assert.equal(counters.downloads, 0);
          // Files on coarse filesystems may require fresh hashing on each scan.
          assert.ok([1, 2].some(scansRun => counters.localReads === scansRun * (fileCount - scans.local.size)));
        } else {
          // Older revisions without persistent scans must re-read unchanged content after restart.
          assert.ok(counters.downloads >= fileCount);
          assert.ok(counters.localReads >= fileCount);
        }
      }

      // Verify outcomes outside the timed operation and without extra network requests.
      const snapshot = await archive.snapshot();
      assert.equal(snapshot.size, paths.length);
      assert.equal(provider.entries.size, paths.length + folders.size + 1);
      for (const [path, data] of expected) {
        const [folder, name] = path.split("/");
        assert.deepEqual(await fs.readFile(join(root, path)), data);
        const remoteFile = provider.child(folders.get(folder), name);
        assert.deepEqual(Buffer.from(remoteFile.data), data);
        assert.equal(snapshot.get(path).hash, createHash("sha256").update(data).digest("hex"));
        assert.equal(snapshot.get(path).size, data.length);
      }
      const history = await archive.history();
      const matched = history.filter(item => item.outcome === "skip");
      assert.ok(matched.length === paths.length || (matched.length === 1 && matched[0].reason.includes(String(paths.length))));
      assert.equal(history.length, matched.length + (phase === "one local edit" ? 1 : 0));
      assert.equal(provider.mutations - beforeMutations, phase === "one local edit" ? 2 : 0);
      if (phase === "one local edit") {
        const change = history.find(entry => entry.path === changedPath && entry.outcome === "upload");
        assert.ok(change?.backup);
        assert.equal(await archive.previewText(change.backup), initial.get(changedPath).toString("utf8"));
      }
    }
    return results;
  } finally {
    global.fetch = originalFetch;
    await fs.rm(root, { recursive: true, force: true });
  }
}

function median(values) {
  const sorted = values.slice().sort((a, b) => a - b);
  const middle = Math.floor(sorted.length / 2);
  return sorted.length % 2 ? sorted[middle] : (sorted[middle - 1] + sorted[middle]) / 2;
}

async function main() {
  const temp = await fs.mkdtemp(join(tmpdir(), "clearsync-benchmark-"));
  try {
    const archive = execFileSync("git", ["archive", baseline, "src"], { cwd: project });
    execFileSync("tar", ["-xf", "-"], { cwd: temp, input: archive });
    const revision = execFileSync("git", ["rev-parse", baseline], { cwd: project, encoding: "utf8" }).trim();
    const implementations = [
      { name: "baseline " + revision.slice(0, 7), modules: load(join(temp, "src")), results: [] },
      { name: "working tree", modules: load(join(project, "src")), results: [] },
    ];
    const fileBytes = [...initial.values()].reduce((sum, data) => sum + data.length, 0);
    console.log(JSON.stringify({
      node: process.version, baseline: revision, trialCount, latencyMsPerRequest: latency,
      files: paths.length, directories: folderCount, fileBytes,
    }));
    // Alternate the order by trial to reduce timing bias from the host.
    for (let index = 0; index < trialCount; index++) {
      const order = index % 2 ? implementations.slice().reverse() : implementations;
      for (const implementation of order) {
        const results = await trial(implementation.modules, temp);
        implementation.results.push(results);
        for (const row of results) {
          console.log(JSON.stringify({ implementation: implementation.name, trial: index + 1, ...row }));
        }
      }
    }
    const metrics = ["previewMs", "applyMs", "totalMs", ...metricNames];
    const summary = [];
    for (const implementation of implementations) {
      for (const [index, { phase }] of implementation.results[0].entries()) {
        const row = { implementation: implementation.name, phase };
        for (const key of metrics) {
          row[key] = Math.round(median(implementation.results.map(trial => trial[index][key])) * 10) / 10;
        }
        summary.push(row);
      }
    }
    console.log("Medians across trials:");
    console.table(summary);
  } finally {
    await fs.rm(temp, { recursive: true, force: true });
  }
}

main().catch(error => {
  console.error(error);
  process.exitCode = 1;
});
