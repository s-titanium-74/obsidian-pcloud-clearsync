const { test } = require("node:test");
const assert = require("node:assert/strict");
const { createHash } = require("node:crypto");
const load = require("./load.cjs");
const { loadScans, saveScans, clearScans, ScanSaver } = load("scan-cache");

const slot = "pcloud-clearsync-scans";
const scope = "public-app:EU-42-7";
const mtime = 1796126400000;
const version = { hash: "a".repeat(64), size: 3, mtime };
const localEntry = { key: `1:92:3:1796126400000000000:1796126400000000001:${mtime}`, version };
const remoteEntry = { key: JSON.stringify([20, 7, 3, "Tue, 01 Dec 2026 12:00:00 +0000", "18446744073709551615"]), version };
const maps = () => ({ scope, local: new Map([["notes/a.md", localEntry]]), remote: new Map([["notes/b.md", remoteEntry]]) });
const storage = () => new Map();
function app(data = storage()) {
  return {
    loadLocalStorage(key) { assert.equal(key, slot); return data.get(key) ?? null; },
    saveLocalStorage(key, value) {
      assert.equal(key, slot);
      if (value === null) data.delete(key);
      else data.set(key, JSON.parse(JSON.stringify(value)));
    },
  };
}
const blank = scope => ({ scope, local: new Map(), remote: new Map() });

test("persisted verified scan maps survive restart within the same vault and scope", async () => {
  const data = storage();
  const initial = app(data);
  await saveScans(initial, maps());
  assert.deepEqual(await loadScans(app(data), scope), maps());
  for (const other of ["public-app:US-42-7", "public-app:EU-43-7", "public-app:EU-42-8", "other-app:EU-42-7"]) {
    assert.deepEqual(await loadScans(app(data), other), blank(other));
  }
  assert.deepEqual(await loadScans(app(), scope), blank(scope));
  const { payload, sha256 } = data.get(slot);
  assert.equal(sha256, createHash("sha256").update(payload).digest("hex"));
  assert.deepEqual(Object.keys(JSON.parse(payload)).sort(), ["local", "remote", "schema", "scope"]);
  const write = initial.saveLocalStorage;
  let writes = 0;
  initial.saveLocalStorage = (...args) => { writes++; write(...args); };
  await saveScans(initial, maps());
  assert.equal(writes, 0);
  clearScans(initial);
  assert.deepEqual(await loadScans(app(data), scope), blank(scope));
});

test("corruption, mismatched format and invalid data safely cause cold scans", async () => {
  const data = storage();
  const instance = app(data);
  await saveScans(instance, maps());
  const original = data.get(slot);
  data.set(slot, { ...original, payload: original.payload.replace("notes/a", "notes/z") });
  assert.deepEqual(await loadScans(instance, scope), blank(scope));
  // Invalid payloads are rejected even with a matching checksum.
  for (const mutate of [
    payload => { payload.schema++; },
    payload => { payload.remote[0][0] = "../b.md"; },
    payload => { payload.remote[0][0] = ".hidden.md"; },
    payload => { payload.remote[0][1] = "wrong"; },
    payload => { payload.remote[0][2] = "wrong"; },
    payload => { payload.remote[0][3] = 4; },
    payload => { payload.remote[0][4] = 0; },
    payload => { payload.remote.push([...payload.remote[0]]); },
    payload => { payload.remote.push(["NOTES/B.md", ...payload.remote[0].slice(1)]); },
    payload => { payload.local[0][1] = localEntry.key.replace("0000000001", "0000000000"); },
    payload => { payload.local = {}; },
  ]) {
    const payload = JSON.parse(original.payload);
    mutate(payload);
    const serialized = JSON.stringify(payload);
    data.set(slot, { payload: serialized, sha256: createHash("sha256").update(serialized).digest("hex") });
    assert.deepEqual(await loadScans(instance, scope), blank(scope));
  }
  data.set(slot, { payload: "x".repeat(1024 * 1024 + 1), sha256: version.hash });
  assert.deepEqual(await loadScans(instance, scope), blank(scope));
});

test("storage failures stay optional and quota errors discard stale persisted data", async () => {
  const data = storage();
  const instance = app(data);
  await saveScans(instance, maps());
  const original = instance.saveLocalStorage;
  instance.saveLocalStorage = (key, value) => {
    if (value !== null) throw new Error("quota exceeded");
    original.call(instance, key, value);
  };
  await saveScans(instance, blank(scope));
  assert.deepEqual(await loadScans(instance, scope), blank(scope));
  instance.loadLocalStorage = () => { throw new Error("unavailable"); };
  assert.deepEqual(await loadScans(instance, scope), blank(scope));
  await saveScans({}, maps());
  assert.deepEqual(await loadScans({}, scope), blank(scope));
  clearScans({});
});

test("large caches fit on restart and fall back to remote priority without compression", async t => {
  const data = storage();
  const instance = app(data);
  const large = maps();
  for (let index = 0; index < 6000; index++) {
    const name = `${index}-${"a".repeat(100)}.md`;
    large.local.set(name, localEntry);
    large.remote.set(name, remoteEntry);
  }
  await saveScans(instance, large);
  assert.equal(JSON.parse(data.get(slot).payload).schema, 2);
  assert.ok(Buffer.byteLength(data.get(slot).payload) <= 1024 * 1024);
  assert.deepEqual(await loadScans(app(data), scope), large);
  assert.deepEqual(await loadScans(app(data), "public-app:EU-43-7"), blank("public-app:EU-43-7"));

  const original = globalThis.CompressionStream;
  t.after(() => { globalThis.CompressionStream = original; });
  let compressions = 0;
  globalThis.CompressionStream = class extends original {
    constructor(format) { super(format); compressions++; }
  };
  await saveScans(instance, large);
  const restarted = app(data);
  const restored = await loadScans(restarted, scope);
  await saveScans(restarted, restored);
  assert.equal(compressions, 0);
  const originalPayload = data.get(slot).payload;
  data.get(slot).payload = originalPayload + " ";
  await saveScans(restarted, restored);
  assert.equal(compressions, 1);
  assert.equal(data.get(slot).payload, originalPayload);
  restored.remote.delete("notes/b.md");
  await saveScans(restarted, restored);
  assert.equal(compressions, 2);
  assert.deepEqual(await loadScans(app(data), scope), restored);
  const pending = saveScans(restarted, large);
  clearScans(restarted);
  await pending;
  assert.equal(data.size, 0);

  globalThis.CompressionStream = undefined;
  await saveScans(instance, large);
  const persisted = await loadScans(instance, scope);
  assert.ok(Buffer.byteLength(data.get(slot).payload) <= 1024 * 1024);
  assert.ok(persisted.remote.size > 0);
  assert.ok(persisted.remote.size < large.remote.size);
  assert.ok(persisted.local.size < 5);
});

test("cancelled saves and concurrent clearing cannot resurrect a cleared cache", async () => {
  const data = storage();
  const instance = app(data);
  const controller = new AbortController();
  const cancelled = saveScans(instance, maps(), controller.signal);
  controller.abort();
  await cancelled;
  assert.equal(data.size, 0);
  const interrupted = saveScans(instance, maps());
  clearScans(instance);
  await interrupted;
  assert.equal(data.size, 0);
  await saveScans(instance, maps());
  const reading = loadScans(instance, scope);
  clearScans(instance);
  assert.deepEqual(await reading, blank(scope));
  const old = saveScans(instance, maps());
  const newer = saveScans(instance, blank(scope));
  await Promise.all([old, newer]);
  assert.deepEqual(await loadScans(instance, scope), blank(scope));
});

test("held saves are written once with the last successful scan", async () => {
  const data = storage();
  const instance = app(data);
  const write = instance.saveLocalStorage;
  let writes = 0, active = true;
  instance.saveLocalStorage = (...args) => { writes++; write(...args); };
  const signal = new AbortController().signal;
  const live = maps();
  const saver = new ScanSaver(instance, live, () => active);
  saver.hold();
  await saver.save(signal);
  live.remote.set("notes/c.md", remoteEntry);
  await saver.save(signal);
  assert.equal(writes, 0);
  const expected = { ...live, local: new Map(live.local), remote: new Map(live.remote) };
  live.remote.clear(); // A failed pCloud scan discards the live map.
  await saver.flush(signal);
  assert.equal(writes, 1);
  assert.deepEqual(await loadScans(app(data), scope), expected);
  await saver.flush(signal);
  assert.equal(writes, 1, "nothing is left to write");

  // After the flush, a manual apply saves normally again.
  await saver.save(signal);
  assert.equal(writes, 2);
  // Urgent saves replace anything still held.
  saver.hold();
  live.local.clear();
  await saver.save(signal);
  live.remote.set("notes/b.md", remoteEntry);
  await saver.save(signal, true);
  assert.equal(writes, 3);
  await saver.flush(signal);
  assert.equal(writes, 3);

  for (const reason of ["inactive", "cancelled"]) {
    const controller = new AbortController();
    saver.hold();
    live.remote.clear();
    await saver.save(signal);
    if (reason === "inactive") active = false;
    else controller.abort();
    await saver.flush(controller.signal);
    assert.equal(writes, 3, reason);
    active = true;
  }
});

test("compressed cache rejects malformed pairs, excessive expansion and invalid paths", async () => {
  const { gzipSync } = require("node:zlib");
  const data = storage();
  const row = ["../note.md", remoteEntry.key, version.hash, version.size, version.mtime];
  for (const text of ["[]".padStart(6 * 1024 * 1024 + 1), "[1]", JSON.stringify([[row, null]])]) {
    const gzip = gzipSync(text).toString("base64");
    const payload = JSON.stringify({ schema: 2, scope, gzip });
    data.set(slot, { payload, sha256: createHash("sha256").update(payload).digest("hex") });
    assert.deepEqual(await loadScans(app(data), scope), blank(scope));
  }
});

test("a change after a verified save cannot persist an invalid row", async () => {
  const data = storage();
  const instance = app(data);
  const current = maps();
  await saveScans(instance, current);
  await saveScans(instance, current);
  assert.equal(data.size, 1);
  current.remote.set("NOTES/B.md", remoteEntry);
  await saveScans(instance, current);
  assert.equal(data.size, 0);
});
