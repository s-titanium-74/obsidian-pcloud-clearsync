const { test } = require("node:test");
const assert = require("node:assert/strict");
const load = require("./load.cjs");
const { prepare } = load("policy");
const errors = load("errors");
const { Engine } = load("engine", {"./errors": errors});
const { version } = load("paths");
const signal = new AbortController().signal;
const noProgress = () => {};
const defaults = { mode: "semi", policy: "ask", days: 30, preferLocal: false };

class Store {
  files = new Map();
  put(path, text, time = 1000) { this.files.set(path, { data: new TextEncoder().encode(text), time }); }
  text(path) { return new TextDecoder().decode(this.files.get(path).data); }
  async scan() {
    const results = new Map();
    for (const [path, {data, time}] of this.files) results.set(path, await version(data, time));
    return results;
  }
  async read(path) { return this.files.get(path)?.data ?? null; }
  async write(path, data) { this.files.set(path, {data, time: 1000}); }
  async remove(path) { this.files.delete(path); }
}

function setup() {
  const local = new Store(), remote = new Store();
  const archive = {
    scope: "example", state: new Map(), backups: [], housekeeping: [], history: [],
    async snapshot() { return new Map(this.state); },
    async save(state) { this.state = new Map(state); },
    async backup(path, data) {
      this.backups.push([path, new TextDecoder().decode(data)]);
      return "backup";
    },
    async prune(days) { this.housekeeping.push(days); },
    async record(entry) { this.history.push(entry); },
  };
  const engine = new Engine(local, remote, archive);
  const run = (options = {}) => prepare(engine, {...defaults, ...options}, signal, noProgress);
  return { local, remote, archive, engine, run };
}

test("semi applies independent changes, holds conflicts across runs and supports manual recovery", async () => {
  const {local, remote, archive, engine, run} = setup();
  local.put("a.md", "old");
  remote.put("b.md", "before");
  await run();
  const old = archive.state.get("a.md");
  local.put("a.md", "A", 5000);
  remote.put("a.md", "B");
  local.put("b.md", "after");
  const first = await run({days:17});
  assert.equal(first.choices.get("a.md"), "defer");
  assert.equal(remote.text("b.md"), "after");
  assert.deepEqual(archive.backups, [["b.md", "before"]]);
  assert.deepEqual(archive.housekeeping, [30, 17]);
  assert.deepEqual(archive.state.get("a.md"), old);
  const retry = await run();
  assert.equal(retry.choices.get("a.md"), "defer");
  assert.equal(retry.plan.steps.find(s => s.path === "a.md").conflict, true);
  retry.choices.set("a.md", "remote");
  await engine.apply(retry.plan, false, 30, signal, noProgress, retry.choices);
  assert.equal(local.text("a.md"), "B");
  assert.deepEqual(archive.backups.at(-1), ["a.md", "A"]);
  assert.equal((await run()).plan, undefined);
});

test("automatic policies back up losing bytes, ties and missing times wait for review", async () => {
  for (const [policy, localTime, remoteTime, winner] of [
    ["local",1000,2000,"L"], ["remote",2000,1000,"R"], ["ask",1000,2000,null],
    ["newest",1000,2000,"R"], ["newest",3000,2000,"L"], ["oldest",3000,1000,"R"],
    ["oldest",1000,2000,"L"], ["newest",1100,1900,null], ["oldest",null,1000,null],
  ]) {
    const {local,remote,archive,run} = setup();
    local.put("conflict","L",localTime);
    remote.put("conflict","R",remoteTime);
    const review = await run({mode:"auto",policy});
    assert.equal(local.text("conflict"), winner ?? "L");
    assert.equal(remote.text("conflict"), winner ?? "R");
    assert.deepEqual(archive.backups, winner ? [["conflict", winner === "L" ? "R" : "L"]] : []);
    assert.equal(!!review.plan, !winner);
    assert.deepEqual(archive.housekeeping, [30]);
  }
});

test("manual and large runs stop before housekeeping and writes in every policy", async () => {
  const {local,remote,archive,run} = setup();
  local.put("one","1");
  assert.ok((await run({mode:"manual"})).plan);
  for(let n=0;n<19;n++) local.put(String(n),"two");
  for (const mode of ["manual","semi","auto"]) {
    assert.ok((await run({mode,policy:"local"})).plan.large);
  }
  assert.equal(remote.files.size,0);
  assert.equal(archive.housekeeping.length,0);
});

test("automatic deletion stops on failed backup, edits beat deletions in policy mode", async () => {
  const {local,remote,archive,run} = setup();
  local.put("a","original");
  await run();
  local.files.delete("a");
  archive.backup = async () => { throw Error("full"); };
  await assert.rejects(run({mode:"auto"}), /full/);
  assert.equal(remote.text("a"),"original");
  remote.put("a","edited");
  assert.equal((await run()).choices.get("a"),"defer");
  await run({mode:"auto",policy:"local"});
  assert.equal(local.text("a"),"edited");
});

test("unsaved notes keep their baseline while unrelated changes sync, then replan after saving", async () => {
  const {local, remote, archive, run} = setup();
  for (const path of ["a.md", "b.md", "c.md"]) local.put(path, "original");
  await run();
  remote.put("a.md", "remote");
  remote.files.delete("b.md");
  local.put("c.md", "local");
  remote.put("z.md", "added");
  local.checkEdits = path => { if (path !== "z.md") throw new errors.DeferredEdit(); };
  const review = await run({mode:"auto", policy:"remote"});
  assert.match(review.status, /Applied 1 change.*Markdown updates deferred: 3/);
  assert.equal(local.text("z.md"), "added");
  assert.equal(local.text("a.md"), "original");
  assert.equal(local.text("b.md"), "original");
  assert.equal(remote.text("c.md"), "original");
  assert.equal(archive.history.filter(h => h.outcome === "deferred").length, 3);
  assert.equal(archive.backups.length, 0);
  assert.deepEqual([...review.choices.values()], ["defer", "defer", "defer"]);
  delete local.checkEdits;
  local.put("a.md", "saved");
  const retry = await run();
  assert.equal(retry.choices.get("a.md"), "defer");
  assert.equal(local.text("a.md"), "saved");
  assert.equal(local.files.has("b.md"), false);
  assert.equal(remote.text("c.md"), "local");
});

function nameCheck(android) {
  const { Local } = load("local", { obsidian: { Platform: { isAndroidApp: android } } });
  return Local.prototype.downloadBlockReason;
}

test("Android measures UTF-8 bytes per component, including the extension", () => {
  const check = nameCheck(true);
  const limit = "文".repeat(84) + ".md";
  assert.equal(check("folder/" + limit), undefined);
  assert.match(check("x" + limit), /256 UTF-8 bytes/);
  assert.match(check("😀".repeat(64) + "/note.md"), /256 UTF-8 bytes/);
  assert.equal(nameCheck(false)("x" + limit), undefined);
});

test("Android keeps an overlong path pending and applies independent downloads in automatic mode", async () => {
  const { local, remote, archive, run } = setup();
  local.downloadBlockReason = nameCheck(true);
  const path = "articles/" + "文".repeat(86) + ".md";
  remote.put(path, "blocked");
  remote.put("z.md", "allowed");
  const review = await run({ mode: "auto", policy: "remote" });
  assert.match(review.status, /Applied 1 change.*Pending review: 1/);
  assert.equal(review.choices.get(path), "defer");
  assert.equal(local.text("z.md"), "allowed");
  assert.equal(local.files.has(path), false);
  assert.equal(archive.state.has(path), false);
  const event = archive.history.find(entry => entry.path === path);
  assert.equal(event.outcome, "deferred");
  assert.match(event.reason, /261 UTF-8 bytes.*255/);
  remote.files.delete(path);
  remote.put("articles/short.md", "blocked");
  assert.equal((await run()).plan, undefined);
  assert.equal(local.text("articles/short.md"), "blocked");
});

test("manual review cannot force an Android-blocked download or delete its remote survivor", async () => {
  const { local, remote, archive, run, engine } = setup();
  local.downloadBlockReason = nameCheck(true);
  const path = "x".repeat(256) + "/note.md";
  remote.put(path, "keep");
  const previous = (await remote.scan()).get(path);
  archive.state.set(path, previous);
  for (let i = 0; i < 19; i++) remote.put(i + ".md", "ok");
  const review = await run({mode:"manual"});
  assert.equal(review.plan.large, false);
  assert.equal(review.plan.steps.find(step => step.path === path).action, "defer");
  assert.equal(review.choices.get(path), "defer");
  review.choices.set(path, "remote");
  await engine.apply(review.plan, false, 30, signal, noProgress, review.choices);
  assert.equal(archive.state.get(path), previous);
  assert.equal(local.files.size, 19);
  assert.equal(remote.text(path), "keep");
  await run({mode:"auto"});
  assert.equal(remote.text(path), "keep");
});

test("a reviewed batch with one 261-byte name still downloads the other 226 files", async () => {
  const { local, remote, archive, run, engine } = setup();
  local.downloadBlockReason = nameCheck(true);
  const path = "articles/" + "文".repeat(86) + ".md";
  remote.put(path, "blocked");
  for (let i = 0; i < 226; i++) remote.put("notes/" + i + ".md", "ok");
  const { plan, choices } = await run({mode:"manual"});
  assert.equal(plan.large, true);
  assert.equal(plan.steps.filter(step => step.action === "download").length, 226);
  await engine.apply(plan, true, 30, signal, noProgress, choices);
  assert.equal(archive.state.size, 226);
  assert.equal(local.files.size, 226);
  assert.equal(local.files.has(path), false);
  assert.deepEqual(archive.history.filter(entry => entry.outcome === "deferred").map(entry => entry.path), [path]);
});

test("automatic runs save scan results once, after whichever stage ends the run", async () => {
  function tracked() {
    const base = setup();
    const log = [];
    let holding = false, held = false;
    const save = async () => { if (holding) held = true; else log.push("saved"); };
    const scans = {
      hold() { holding = true; },
      async flush() { if (held) log.push("saved once"); holding = held = false; },
    };
    const engine = new Engine(base.local, base.remote, base.archive, undefined, save, save);
    const run = (options, life = signal) => prepare(engine, {...defaults, ...options}, life, noProgress, scans);
    return {...base, log, engine, run};
  }
  const only = ["saved once"];

  const upload = tracked();
  upload.local.put("a.md", "new");
  await upload.run();
  assert.deepEqual(upload.log.splice(0), only, "preview, recheck and remote change");
  await upload.run();
  assert.deepEqual(upload.log.splice(0), only, "no changes");
  upload.remote.put("b.md", "new");
  await upload.run();
  assert.deepEqual(upload.log.splice(0), only, "download only");
  upload.local.put("c.md", "one");
  upload.remote.put("c.md", "two");
  upload.local.put("d.md", "independent");
  assert.equal((await upload.run()).plan.steps.filter(step => step.action !== "skip").length, 1);
  assert.deepEqual(upload.log.splice(0), only, "pending conflict");

  // Manual review keeps saving after each scan, as it can wait for the user.
  await upload.run({mode: "manual"});
  assert.deepEqual(upload.log.splice(0), ["saved"]);

  const large = tracked();
  for (let i = 0; i < 20; i++) large.local.put(i + ".md", "new");
  const review = await large.run();
  assert.ok(review.plan.large);
  assert.deepEqual(large.log.splice(0), only, "saved before the review opens");
  await large.engine.apply(review.plan, true, 30, signal, noProgress);
  assert.deepEqual(large.log, ["saved", "saved"], "a confirmed apply saves normally");

  const failing = tracked();
  failing.local.put("a.md", "new");
  failing.remote.write = async () => { throw new Error("offline"); };
  await assert.rejects(failing.run(), /offline/);
  assert.deepEqual(failing.log, only, "partial failure");
});
