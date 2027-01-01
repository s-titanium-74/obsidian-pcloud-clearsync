// Run with: node --expose-gc scripts/scale.cjs [100|1000|10000] [mock latency in ms] [--initial|--io|--profile|--coalesce]
const assert = require("node:assert/strict");
const { createHash } = require("node:crypto");
const fs = require("node:fs/promises");
const os = require("node:os");
const { join } = require("node:path");
const { performance } = require("node:perf_hooks");
const { setImmediate: yieldRequest, setTimeout: wait } = require("node:timers/promises");
const { buildSync } = require("esbuild");

const count = Number(process.argv[2] ?? 1000);
const latency = Number(process.argv[3] ?? 0);
assert.ok([100, 1000, 10000].includes(count), "Choose 100, 1,000 or 10,000 files.");
assert.ok(Number.isFinite(latency) && latency >= 0, "Latency must be nonnegative.");
const initial = process.argv[4] === "--initial";
const io = process.argv[4] === "--io";
const coalesce = process.argv[4] === "--coalesce";
const profiling = coalesce || process.argv[4] === "--profile";
const filesPerFolder = 50;
const scope = "scale:EU-1-1";
const timestamp = new Date("2020-01-01T00:00:00Z");
const changedTimestamp = new Date("2020-02-01T00:00:00Z");
const signal = new AbortController().signal;

class FileSystemAdapter {}

function load() {
  const modules = ["engine", "cloud", "local", "archive", "scan-cache"];
  const { outputFiles } = buildSync({
    stdin: {
      contents: modules.map(name => "export * from './" + name + "';").join("\n"),
      resolveDir: join(__dirname, "../src"),
    },
    bundle: true, platform: "browser", format: "cjs", write: false,
    external: ["obsidian", "fs"], define: { window: "globalThis" },
  });
  const module = { exports: {} };
  new Function("module", "exports", "require", outputFiles[0].text)(module, module.exports, id => {
    if (id === "obsidian") return { FileSystemAdapter, Platform: { isDesktop: true, isDesktopApp: true } };
    if (id === "fs") return { promises: fs };
    throw new Error("Unexpected module: " + id);
  });
  return module.exports;
}

const { Engine, Cloud, Local, Archive, loadScans, saveScans } = load();
const sha = data => createHash("sha256").update(data).digest("hex");
const describe = data => ({ hash: sha(data), size: data.length, mtime: timestamp.getTime() });

function createCounters() {
  return {
    requests: 0, listRequests: 0, recursiveLists: 0, downloads: 0, downloadBytes: 0,
    uploadBytes: 0, metadataBytes: 0, remoteMutations: 0, localReads: 0, localBytes: 0,
    fileWrites: 0, writtenBytes: 0, cacheWrites: 0, historyWrites: 0,
    archiveStateWrites: 0, archiveStateBytes: 0, peakRequests: 0, peakDownloads: 0, peakLocalReads: 0,
  };
}

function adapter(root, measure) {
  const absolute = path => join(root, path);
  let inFlight = 0;
  return Object.assign(new FileSystemAdapter(), {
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
      const full = name => path ? path + "/" + name : name;
      return {
        files: entries.filter(entry => !entry.isDirectory()).map(entry => full(entry.name)).sort(),
        folders: entries.filter(entry => entry.isDirectory()).map(entry => full(entry.name)).sort(),
      };
    },
    exists: path => fs.access(absolute(path)).then(() => true, () => false),
    mkdir: path => fs.mkdir(absolute(path)),
    read: path => fs.readFile(absolute(path), "utf8"),
    async write(path, data) {
      measure.current.fileWrites++;
      measure.current.writtenBytes += Buffer.byteLength(data);
      if (path.includes("/history-")) measure.current.historyWrites++;
      if (/\/state-\d{12}\.json\.pending-/.test(path)) {
        measure.current.archiveStateWrites++;
        measure.current.archiveStateBytes += Buffer.byteLength(data);
      }
      await fs.writeFile(absolute(path), data);
    },
    async readBinary(path) {
      const eligible = !path.startsWith(".obsidian/");
      if (eligible) {
        measure.current.localReads++;
        measure.current.peakLocalReads = Math.max(measure.current.peakLocalReads, ++inFlight);
      }
      try {
        const data = await fs.readFile(absolute(path));
        if (eligible) measure.current.localBytes += data.length;
        return Uint8Array.from(data).buffer;
      } finally {
        if (eligible) inFlight--;
      }
    },
    async writeBinary(path, data) {
      measure.current.fileWrites++;
      measure.current.writtenBytes += data.byteLength;
      await fs.writeFile(absolute(path), new Uint8Array(data));
    },
    rename: (source, destination) => fs.rename(absolute(source), absolute(destination)),
    remove: path => fs.unlink(absolute(path)),
    rmdir: (path, recursive) => fs.rm(absolute(path), { recursive }),
  });
}

class FakeCloud {
  entries = new Map();
  children = new Map();
  nextId = 1;
  inFlight = 0;
  downloadsInFlight = 0;

  constructor(measure) {
    this.measure = measure;
    this.root = this.folder(-1, "vault");
  }

  folder(parent, name) {
    const folderid = this.nextId++;
    const metadata = { folderid, parentfolderid: parent, name, isfolder: true };
    this.entries.set(folderid, { metadata });
    this.children.set(folderid, new Map());
    if (this.children.has(parent)) this.children.get(parent).set(name, folderid);
    return folderid;
  }

  file(parent, name, data, modified = timestamp) {
    const children = this.children.get(parent);
    const fileid = children.get(name) ?? this.nextId++;
    const metadata = {
      fileid, parentfolderid: parent, name, isfolder: false, size: data.length,
      modified: modified.toUTCString(), hash: createHash("sha256").update(data).digest().readBigUInt64BE().toString(),
    };
    children.set(name, fileid);
    this.entries.set(fileid, { metadata, data });
    return metadata;
  }

  remove(fileid) {
    const entry = this.entries.get(fileid);
    this.children.get(entry.metadata.parentfolderid).delete(entry.metadata.name);
    this.entries.delete(fileid);
    return entry.metadata;
  }

  child(parent, name) {
    return this.entries.get(this.children.get(parent)?.get(name));
  }

  list(folder, recursive) {
    const metadata = this.entries.get(folder).metadata;
    const contents = [...this.children.get(folder).values()].map(id => {
      const entry = this.entries.get(id).metadata;
      return entry.isfolder && recursive ? this.list(id, true) : entry;
    });
    return { ...metadata, contents };
  }

  async fetch(href, options) {
    const counters = this.measure.current;
    counters.requests++;
    counters.peakRequests = Math.max(counters.peakRequests, ++this.inFlight);
    const url = new URL(href);
    const content = url.hostname === "c12.pcloud.com";
    if (content) {
      counters.downloads++;
      counters.peakDownloads = Math.max(counters.peakDownloads, ++this.downloadsInFlight);
    }
    try {
      // Yield even at zero artificial latency, exposing actual request concurrency.
      if (latency) await wait(latency);
      else await yieldRequest();
      assert.equal(options.redirect, "error");
      if (content) {
        const data = this.entries.get(Number(url.pathname.slice(1))).data;
        counters.downloadBytes += data.length;
        return new Response(data);
      }
      assert.equal(url.hostname, "eapi.pcloud.com");
      const fields = options.body;
      assert.equal(fields.get("access_token"), "mock-token");
      const response = fields => {
        const body = JSON.stringify({ result: 0, ...fields });
        counters.metadataBytes += Buffer.byteLength(body);
        return new Response(body);
      };
      const folder = Number(fields.get("folderid"));
      const file = Number(fields.get("fileid"));
      switch (url.pathname) {
        case "/listfolder": {
          counters.listRequests++;
          const recursive = fields.get("recursive") === "1";
          if (recursive) counters.recursiveLists++;
          return response({ metadata: this.list(folder, recursive) });
        }
        case "/stat": return response({ metadata: this.entries.get(file).metadata });
        case "/getfilelink": return response({ hosts: ["c12.pcloud.com"], path: "/" + file });
        case "/createfolder": {
          counters.remoteMutations++;
          return response({ metadata: this.entries.get(this.folder(folder, fields.get("name"))).metadata });
        }
        case "/uploadfile": {
          counters.remoteMutations++;
          const part = fields.get("file");
          counters.uploadBytes += part.size;
          const data = Buffer.from(await part.arrayBuffer());
          // Real pCloud uploads return SHA-1 in both regions.
          return response({ metadata: [this.file(folder, part.name, data, changedTimestamp)],
            checksums: [{ sha1: createHash("sha1").update(data).digest("hex") }] });
        }
        case "/renamefile": {
          counters.remoteMutations++;
          const entry = this.entries.get(file);
          const parent = Number(fields.get("tofolderid"));
          const name = fields.get("toname");
          const replaced = this.child(parent, name);
          if (replaced) this.remove(replaced.metadata.fileid);
          this.children.get(entry.metadata.parentfolderid).delete(entry.metadata.name);
          this.children.get(parent).set(name, file);
          Object.assign(entry.metadata, { parentfolderid: parent, name });
          return response({ metadata: { ...entry.metadata, deletedfileid: replaced?.metadata.fileid } });
        }
        case "/deletefile": {
          counters.remoteMutations++;
          return response({ metadata: this.remove(file) });
        }
        default: throw new Error("Unexpected mock endpoint: " + url.pathname);
      }
    } finally {
      this.inFlight--;
      if (content) this.downloadsInFlight--;
    }
  }
}

function fixtureData(index) {
  if (index % 10 === 0) {
    const data = Buffer.alloc(16 * 1024);
    for (let offset = 0; offset < data.length; offset++) data[offset] = (offset + index) % 256;
    data.writeUInt32LE(index);
    return data;
  }
  return Buffer.from(("# Note " + String(index).padStart(5, "0") + "\nA deterministic scale-test paragraph.\n").repeat(20));
}

function filePath(index) {
  return "folder-" + String(Math.floor(index / filesPerFolder)).padStart(3, "0") + "/note-" +
    String(index).padStart(5, "0") + (index % 10 === 0 ? ".bin" : ".md");
}

function memory() {
  const { rss, heapUsed } = process.memoryUsage();
  return { rss, heapUsed };
}

async function main() {
  const temp = await fs.mkdtemp(join(os.tmpdir(), "clearsync-scale-"));
  const measure = { current: createCounters() };
  const deviceStorage = new Map();
  const newApp = () => ({
    ...require("../test/vault.cjs")(adapter(temp, measure)),
    loadLocalStorage: key => deviceStorage.has(key) ? JSON.parse(deviceStorage.get(key)) : null,
    saveLocalStorage: (key, value) => {
      measure.current.cacheWrites++;
      if (value === null) deviceStorage.delete(key);
      else deviceStorage.set(key, JSON.stringify(value));
    },
  });
  let app = newApp();
  const cloud = new FakeCloud(measure);
  const folders = new Map();
  const expected = new Map();
  const originalFetch = global.fetch;
  global.fetch = cloud.fetch.bind(cloud);
  let scans;
  let lastEngine;
  let lastPlan;
  try {
    let fixtureBytes = 0;
    await app.vault.adapter.mkdir(".obsidian");
    for (let index = 0; index < count; index++) {
      const path = filePath(index);
      const [folder, name] = path.split("/");
      if (!folders.has(folder)) {
        await app.vault.adapter.mkdir(folder);
        folders.set(folder, cloud.folder(cloud.root, folder));
      }
      const data = fixtureData(index);
      await app.vault.adapter.writeBinary(path, data);
      await fs.utimes(join(temp, path), timestamp, timestamp);
      cloud.file(folders.get(folder), name, data);
      expected.set(path, describe(data));
      fixtureBytes += data.length;
    }
    // Seed a fully synced baseline in one durable write. The measured phases start after setup.
    if (!initial) await new Archive(app, scope).save(expected);
    console.log(JSON.stringify({
      node: process.version, platform: os.platform(), cpu: os.cpus()[0].model,
      files: count, folders: folders.size, binaryFiles: count / 10, fixtureBytes, mockLatencyMs: latency,
      seededStateBytes: measure.current.archiveStateBytes, gcAvailable: !!global.gc,
    }));

    function cacheStorage() {
      const envelope = [...deviceStorage.values()][0];
      if (!envelope) return { payloadBytes: 0, persistedLocal: 0, persistedRemote: 0 };
      const { payload } = JSON.parse(envelope);
      const decoded = JSON.parse(payload);
      if (decoded.gzip) {
        const pairs = JSON.parse(require("node:zlib").gunzipSync(Buffer.from(decoded.gzip, "base64")));
        return {
          payloadBytes: Buffer.byteLength(payload),
          persistedRemote: pairs.filter(pair => pair[0]).length,
          persistedLocal: pairs.filter(pair => pair[1]).length,
        };
      }
      return {
        payloadBytes: Buffer.byteLength(payload), persistedLocal: decoded.local.length,
        persistedRemote: decoded.remote.length,
      };
    }

    async function phase(label, run) {
      lastPlan = undefined;
      lastEngine = undefined;
      if (global.gc) global.gc();
      const before = memory();
      const peak = { ...before };
      function sample() {
        const current = memory();
        peak.rss = Math.max(peak.rss, current.rss);
        peak.heapUsed = Math.max(peak.heapUsed, current.heapUsed);
      }
      const sampler = setInterval(sample, 20);
      const start = performance.now();
      measure.current = createCounters();
      let detail;
      try {
        detail = await run();
        sample();
      } finally {
        clearInterval(sampler);
      }
      const elapsedMs = Math.round(performance.now() - start);
      const current = measure.current;
      assert.ok(current.peakRequests <= 6);
      assert.ok(current.peakDownloads <= 6);
      assert.ok(current.peakLocalReads <= 16);
      console.log(JSON.stringify({
        phase: label, elapsedMs, ...current, ...detail, ...cacheStorage(),
        localCache: scans.local.size, remoteCache: scans.remote.size,
        startRssMiB: Math.round(before.rss / 1048576), peakRssMiB: Math.round(peak.rss / 1048576),
        startHeapMiB: Math.round(before.heapUsed / 1048576), peakHeapMiB: Math.round(peak.heapUsed / 1048576),
      }));
    }

    let changing = false;
    async function newEngine() {
      if (!scans) scans = await loadScans(app, scope);
      const local = new Local(app, undefined, scans.local);
      const remote = new Cloud({ region: "EU", account: "1", token: "mock-token" },
        { id: cloud.root, path: "/vault" }, undefined, undefined, scans.remote);
      const archive = new Archive(app, scope);
      const persist = scanSignal => saveScans(app, scans, scanSignal);
      if (profiling) {
        const timed = require("./profile.cjs")(measure, local, remote, archive);
        let calls = 0;
        const scanned = scanSignal => {
          // Counterfactual for this immediate-apply workload only. Keep both
          // scans and all safety checks, defer just the optional cache saves.
          if (coalesce && changing) return Promise.resolve();
          return timed(++calls === 1 ? "previewCache" : "recheckCache", persist, scanSignal);
        };
        lastEngine = new Engine(local, remote, archive, undefined, scanned,
          scanSignal => timed("finalCache", persist, scanSignal));
      } else {
        lastEngine = new Engine(local, remote, archive, undefined, persist, persist);
      }
      return { local, remote };
    }

    const actionCounts = steps => {
      const result = { skip: 0, upload: 0, download: 0, "delete-local": 0, "delete-remote": 0, conflicts: 0 };
      for (const step of steps) {
        result[step.action]++;
        if (step.conflict) result.conflicts++;
      }
      return result;
    };
    async function preview(wanted) {
      const { local, remote } = await newEngine();
      lastPlan = await lastEngine.preview(true, signal);
      assert.equal(lastPlan.baselineSize, count);
      assert.deepEqual(new Map(lastPlan.steps.filter(step => step.action !== "skip").map(step => [step.path, step.action])), wanted);
      for (const step of lastPlan.steps.filter(step => step.action === "skip")) {
        const entry = expected.get(step.path);
        assert.equal(step.local?.hash, entry.hash);
        assert.equal(step.remote?.hash, entry.hash);
      }
      return { ...actionCounts(lastPlan.steps), localHits: local.cacheHits, remoteHits: remote.cacheHits };
    }

    if (initial) {
      await phase("initial reconciliation", async () => {
        await newEngine();
        const plan = await lastEngine.preview(true, signal);
        assert.equal(plan.baselineSize, 0);
        assert.equal(actionCounts(plan.steps).skip, count);
        await lastEngine.apply(plan, true, 30, signal, () => {});
        return actionCounts(plan.steps);
      });
      const snapshot = await new Archive(newApp(), scope).snapshot();
      assert.equal(snapshot.size, count);
      for (const [path, file] of expected) assert.equal(snapshot.get(path)?.hash, file.hash);
      console.log(JSON.stringify({ verifiedFiles: count, processMaxRssMiB: Math.round(process.resourceUsage().maxRSS / 1024) }));
      return;
    }

    await phase("cold preview", async () => {
      const detail = await preview(new Map());
      assert.equal(measure.current.downloads, count);
      assert.equal(measure.current.localReads, count);
      return detail;
    });
    await phase("warm preview", async () => {
      const detail = await preview(new Map());
      assert.equal(measure.current.downloads, 0);
      assert.equal(measure.current.localReads, count - detail.localHits);
      return detail;
    });
    await phase("restart preview", async () => {
      scans = undefined;
      app = newApp();
      const cached = await loadScans(app, scope);
      scans = cached;
      const loadedLocal = scans.local.size;
      const loadedRemote = scans.remote.size;
      const detail = await preview(new Map());
      assert.equal(loadedRemote, detail.remoteHits);
      assert.equal(loadedLocal, detail.localHits);
      assert.equal(measure.current.downloads, count - loadedRemote);
      assert.equal(measure.current.localReads, count - loadedLocal);
      return { ...detail, loadedLocal, loadedRemote };
    });

    const changed = new Map();
    const backups = new Map();
    const localEdit = async (path, data) => {
      await app.vault.adapter.writeBinary(path, data);
      await fs.utimes(join(temp, path), changedTimestamp, changedTimestamp);
    };
    const remoteEdit = (path, data, modified = changedTimestamp) => {
      const [folder, name] = path.split("/");
      cloud.file(folders.get(folder), name, data, modified);
    };
    if (io) {
      // Start every phase with a warm cache. Simulate a fresh app after uploads.
      async function sync(label, direction, files) {
        const wanted = new Map();
        for (let i = 0; i < files; i++) {
          const path = filePath(i);
          const data = Buffer.from(label + "-" + i);
          if (direction !== "download") await localEdit(path, data);
          if (direction !== "upload") remoteEdit(path, data);
          if (direction !== "skip") wanted.set(path, direction);
          expected.set(path, describe(data));
        }
        await phase(label, async () => {
          const detail = await preview(wanted);
          assert.equal(await lastEngine.apply(lastPlan, true, 30, signal, () => {}), 0);
          return detail;
        });
        const state = await new Archive(app, scope).snapshot();
        assert.equal(state.size, count);
        for (const [path, entry] of expected) {
          const [folder, name] = path.split("/");
          assert.equal(sha(await fs.readFile(join(temp, path))), entry.hash);
          assert.equal(sha(cloud.child(folders.get(folder), name).data), entry.hash);
          assert.equal(state.get(path).hash, entry.hash);
        }
      }
      await sync("no changes", "skip", 0);
      for (const size of [1, 100]) {
        await sync("upload " + size, "upload", size);
        app = newApp();
        scans = undefined;
        await phase("restart after upload " + size, () => preview(new Map()));
        await sync("download " + size, "download", size);
        await sync("matching edits " + size, "skip", size);
      }
      return;
    }
    const path0 = filePath(0);
    const path1 = filePath(1);
    const path2 = filePath(2);
    const path3 = filePath(3);
    const path4 = filePath(4);
    const binary = fixtureData(0);
    binary[99] ^= 255;
    const text = Buffer.from("Edited locally.");
    const conflictLocal = Buffer.from("Local conflict version");
    const conflictRemote = Buffer.from("Remote conflict version");
    const newLocal = "folder-000/new-local.bin";
    const newRemote = "folder-000/new-remote.md";
    // Changed targets and deletion survivors must be retained in the real recovery archive.
    for (const path of [path0, path1, path2, path3]) backups.set(path, expected.get(path).hash);
    backups.set(path4, sha(conflictRemote));
    await localEdit(path1, text);
    expected.set(path1, describe(text));
    changed.set(path1, "upload");
    remoteEdit(path0, binary);
    expected.set(path0, describe(binary));
    changed.set(path0, "download");
    await app.vault.adapter.remove(path2);
    expected.delete(path2);
    changed.set(path2, "delete-remote");
    const [folder3, name3] = path3.split("/");
    cloud.remove(cloud.child(folders.get(folder3), name3).metadata.fileid);
    expected.delete(path3);
    changed.set(path3, "delete-local");
    await localEdit(path4, conflictLocal);
    remoteEdit(path4, conflictRemote, new Date("2020-01-15T00:00:00Z"));
    expected.set(path4, describe(conflictLocal));
    changed.set(path4, "upload");
    const newBinary = fixtureData(10);
    await localEdit(newLocal, newBinary);
    expected.set(newLocal, describe(newBinary));
    changed.set(newLocal, "upload");
    const newNote = Buffer.from("New remote Markdown.");
    remoteEdit(newRemote, newNote);
    expected.set(newRemote, describe(newNote));
    changed.set(newRemote, "download");

    changing = true;
    await phase("changed preview and apply", async () => {
      const changedStart = performance.now();
      const detail = await preview(new Map([...changed].sort(([a], [b]) => a < b ? -1 : 1)));
      assert.equal(detail.conflicts, 1);
      const previewMs = Math.round(performance.now() - changedStart);
      await lastEngine.apply(lastPlan, true, 30, signal, () => {});
      return { ...detail, previewMs };
    });

    changing = false;
    if (coalesce) assert.equal(measure.current.cacheWrites, 1);
    // Use the original post-apply storage for restart, before the next preview refreshes it.
    const savedStorage = new Map(deviceStorage);
    const archive = new Archive(app, scope);
    const baseline = await archive.snapshot();
    assert.equal(baseline.size, count);
    assert.equal(cloud.entries.size, count + folders.size + 1);
    for (const [path, entry] of expected) {
      const [folder, name] = path.split("/");
      assert.equal(sha(await fs.readFile(join(temp, path))), entry.hash);
      assert.equal(sha(cloud.child(folders.get(folder), name).data), entry.hash);
      assert.equal(baseline.get(path).hash, entry.hash);
      assert.equal(baseline.get(path).size, entry.size);
    }
    for (const path of [path2, path3]) {
      assert.equal(await app.vault.adapter.exists(path), false);
      const [folder, name] = path.split("/");
      assert.equal(cloud.child(folders.get(folder), name), undefined);
    }
    const history = await archive.history();
    assert.equal(history.length, changed.size);
    for (const [path, hash] of backups) {
      const item = history.find(entry => entry.path === path);
      assert.ok(item?.backup, "Missing backup for " + path);
      const name = await archive.restore(item.backup, signal);
      assert.equal(sha(await fs.readFile(join(temp, name))), hash);
      await app.vault.adapter.remove(name);
    }
    assert.equal(history.filter(entry => entry.backup).length, backups.size);
    await phase("reconciled preview", async () => {
      const detail = await preview(new Map());
      assert.equal(detail.skip, count);
      return detail;
    });
    if (profiling) {
      deviceStorage.clear();
      for (const [key, value] of savedStorage) deviceStorage.set(key, value);
      app = newApp();
      scans = undefined;
      await phase("restart after changes", () => preview(new Map()));
    }
    console.log(JSON.stringify({
      verifiedFiles: expected.size, verifiedRecoveries: backups.size, historyEntries: history.length,
      processMaxRssMiB: Math.round(process.resourceUsage().maxRSS / 1024),
    }));
  } finally {
    global.fetch = originalFetch;
    await fs.rm(temp, { recursive: true, force: true });
  }
}

main().catch(error => {
  console.error(error);
  process.exitCode = 1;
});
