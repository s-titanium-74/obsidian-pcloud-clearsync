const {test} = require("node:test");
const assert = require("node:assert/strict");
const load = require("./load.cjs");
globalThis.crypto ??= require("node:crypto").webcrypto;
const {Engine, requiresConfirmation} = load("engine");
const {version, registerPath, validateCombined, validatePath} = load("paths");
const signal = new AbortController().signal;
const bytes = str => new TextEncoder().encode(str);

class Store {
    files = new Map();
    fail = false;
    reads = 0;
    async set(path, value, mtime = 1000) { this.files.set(path, {data: bytes(value), mtime}); }
    async scan() {
        return new Map(await Promise.all([...this.files].map(async ([p, f]) => [p, await version(f.data, f.mtime)])));
    }
    async read(path) { this.reads++; return this.files.get(path)?.data ?? null; }
    async write(path, data) {
        if (this.fail) throw new Error("interrupted");
        this.files.set(path, {data, mtime: 1000});
    }
    async remove(path) { this.files.delete(path); }
}
const setup = limits => {
    const local = new Store();
    const remote = new Store();
    const archive = {
        scope: "root", baseline: new Map(), backups: [], events: [], saves: 0,
        async snapshot() { return new Map(this.baseline); },
        async save(baseline) { this.saves++; this.baseline = new Map(baseline); },
        async backup(path, data) {
            if (this.fail) throw new Error("backup failed");
            this.backups.push([path, new TextDecoder().decode(data)]);
            return "backup";
        },
        async record(entry) { this.events.push(entry); },
        async prune() { this.prunes = (this.prunes ?? 0) + 1; },
    };
    return {local, remote, archive, engine: new Engine(local, remote, archive, limits)};
};
const apply = (engine, plan, confirmed = false) => engine.apply(plan, confirmed, 30, signal, () => {});
const action = (plan, path) => plan.steps.find(s => s.path === path)?.action;

test("first sync copies both sides, preferences break same-second conflicts, steady state skips", async () => {
    const {local, remote, archive, engine} = setup();
    await local.set("z.md", "local");
    await remote.set("a.png", "remote");
    await local.set("conflict.md", "L", 1999);
    await remote.set("conflict.md", "R", 1000);
    const plan = await engine.preview(false, signal);
    assert.deepEqual(plan.steps.map(s => s.path), ["a.png", "conflict.md", "z.md"]);
    assert.equal(action(plan,"conflict.md"), "download");
    assert.equal(archive.baseline.size, 0);
    await apply(engine, plan);
    assert.deepEqual(archive.backups, [["conflict.md","L"]]);
    const steady = await engine.preview(false, signal);
    assert.ok(steady.steps.every(s => s.action === "skip"));
    const counts = [local.reads, remote.reads, archive.events.length, archive.saves];
    await apply(engine, steady);
    assert.deepEqual([local.reads, remote.reads, archive.events.length, archive.saves], counts);

});
test("one-sided edits and deletions follow baseline, concurrent edit beats deletion", async () => {
    const {local, remote, engine} = setup();
    for (const name of ["delete.md", "edit.md", "edit-delete.md"]) await local.set(name, "before");
    await apply(engine, await engine.preview(false, signal));
    local.files.delete("delete.md");
    await remote.set("edit.md","after");
    remote.files.delete("edit-delete.md");
    await local.set("edit-delete.md","keep");
    const plan = await engine.preview(false, signal);
    assert.equal(action(plan,"delete.md"), "delete-remote");
    assert.equal(action(plan,"edit.md"), "download");
    assert.equal(action(plan,"edit-delete.md"), "upload");
    await apply(engine, plan);
    assert.equal(remote.files.has("delete.md"), false);
});
test("unavailable timestamps use preference, different valid seconds choose newest", async () => {
    const {local, remote, engine} = setup();
    await local.set("a.md","L",NaN);
    await remote.set("a.md","R",2000);
    await local.set("b.md","L",3000);
    await remote.set("b.md","R",1000);
    const plan = await engine.preview(true, signal);
    assert.equal(action(plan,"a.md"),"upload");
    assert.equal(action(plan,"b.md"),"upload");
    assert.equal(action(await engine.preview(false,signal),"a.md"),"download");
});
test("backup failure leaves target untouched, stale plan and cross-root plan rejected", async () => {
    const {local, remote, archive, engine} = setup();
    await local.set("a","L");
    await remote.set("a","R");
    archive.fail = true;
    await assert.rejects(apply(engine, await engine.preview(false, signal)), /backup failed/);
    assert.equal(new TextDecoder().decode(await local.read("a")), "L");
    const stale = await engine.preview(true,signal);
    await remote.set("a","new");
    await assert.rejects(apply(engine, stale), /changed/);
    const other = new Engine(local, remote, {...archive, scope:"other"});
    const plan = await other.preview(true,signal);
    await assert.rejects(apply(engine,plan), /fresh/);
});
test("failed second operation preserves completed baseline and retry reconciles", async () => {
    const {local, remote, archive, engine} = setup();
    await local.set("a","one");
    await remote.set("b","two");
    local.fail = true;
    await assert.rejects(apply(engine,await engine.preview(false,signal)), /interrupted/);
    assert.ok(archive.baseline.has("a"));
    assert.ok(!archive.baseline.has("b"));
    local.fail = false;
    await apply(engine,await engine.preview(false,signal));
    assert.equal(archive.baseline.size,2);
});
test("large sync pauses before mutation and overlapping runs fail", async () => {
    const {local, remote, engine} = setup();
    for(let i=0;i<20;i++) await local.set(String(i),"file");
    const plan = await engine.preview(false,signal);
    assert.equal(plan.large,true);
    await assert.rejects(apply(engine,plan), /confirmation/);
    assert.equal(remote.files.size,0);
    const syncing = apply(engine,plan,true);
    await assert.rejects(engine.preview(false,signal), /already running/);
    await syncing;
});

test("custom change threshold follows the selected changes and cannot be bypassed by editing a preview", async () => {
    const limits = {changeLimit: 2, deleteLimit: 5};
    const {local, remote, engine} = setup(limits);
    await local.set("a", "new");
    await local.set("b", "new");
    limits.changeLimit = 200;
    const plan = await engine.preview(false, signal);
    assert.equal(plan.large, true);
    assert.deepEqual(plan.limits, {changeLimit: 2, deleteLimit: 5});
    assert.equal(requiresConfirmation(plan, new Map()), true);
    const choices = new Map([["a", "defer"]]);
    assert.equal(requiresConfirmation(plan, choices), false);
    plan.limits.changeLimit = 200;
    await assert.rejects(apply(engine, plan), /confirmation/);
    assert.equal(remote.files.size, 0);
    await engine.apply(plan, false, 30, signal, () => {}, choices);
    assert.deepEqual([...remote.files.keys()], ["b"]);
});

test("custom deletion threshold preserves percentage guard and invalid limits retain defaults", async () => {
    const {local, remote, archive, engine} = setup({changeLimit: 50, deleteLimit: 1});
    for (let i = 0; i < 8; i++) await local.set(String(i), "new");
    await apply(engine, await engine.preview(false,signal));
    local.files.delete("0");
    const plan = await engine.preview(false, signal);
    assert.equal(plan.large, true);
    assert.equal(requiresConfirmation(plan, new Map([["0", "remote"]])), false);
    await assert.rejects(apply(engine, plan), /confirmation/);
    local.files.delete("1");
    const permissive = new Engine(local, remote, archive, {changeLimit: 50, deleteLimit: 50});
    const percentage = await permissive.preview(false, signal);
    assert.equal(percentage.large, true);
    const fallback = new Engine(local, remote, archive, {changeLimit: 0, deleteLimit: Infinity});
    const defaulted = await fallback.preview(false, signal);
    assert.deepEqual(defaulted.limits, {changeLimit: 20, deleteLimit: 5});
});
test("reject unsafe names and collisions across files and empty directories", () => {
    for (const path of ["../a","/a","a\\b","a//b","CON.txt","a."]) assert.throws(() => validatePath(path), /Unsafe/);
    const a = new Map();
    const b = new Map();
    registerPath(a,"Notes",true);
    registerPath(b,"notes/a.md",false);
    assert.throws(() => validateCombined(a,b), /Conflicting/);
    const c = new Map();
    registerPath(c,"Notes",false);
    assert.throws(() => validateCombined(a,c), /Conflicting/);
});

test("local store stages writes, verifies expected contents, and excludes settings", async t => {
    const fs = require("node:fs/promises");
    const os = require("node:os");
    const path = require("node:path");
    const root = await fs.mkdtemp(path.join(os.tmpdir(), "clearsync-local-"));
    t.after(() => fs.rm(root, {recursive:true, force:true}));
    const abs = value => path.join(root,value);
    let reads = 0;
    let listings = 0;
    const adapter = {
        getBasePath: () => root,
        stat: async value => {
            const stat = await fs.stat(abs(value)).catch(err => {
                if (err.code === "ENOENT") return null;
                throw err;
            });
            return stat && {type:stat.isDirectory() ? "folder" : "file",size:stat.size,mtime:stat.mtimeMs};
        },
        list: async value => {
            listings++;
            const entries = await fs.readdir(abs(value),{withFileTypes:true});
            const full = entry => value ? value + "/" + entry.name : entry.name;
            return {
                files: entries.filter(entry => !entry.isDirectory()).map(full),
                folders: entries.filter(entry => entry.isDirectory()).map(full)
            };
        },
        exists: value => fs.access(abs(value)).then(() => true, () => false),
        mkdir: value => fs.mkdir(abs(value)),
        readBinary: async value => {
            reads++;
            return Uint8Array.from(await fs.readFile(abs(value))).buffer;
        },
        writeBinary: (value,data) => fs.writeFile(abs(value),new Uint8Array(data)),
        rename: async (from,to) => {
            if (locked && from === "notes/a.bin") throw new Error("Private path: " + from);
            if (await adapter.exists(to)) throw new Error("Destination exists");
            return fs.rename(abs(from),abs(to));
        },
        remove: value => fs.unlink(abs(value)),
    };
    class FileSystemAdapter {}
    Object.setPrototypeOf(adapter, FileSystemAdapter.prototype);
    let locked = false;
    let coarseTime = false;
    const native = { ...fs, lstat: async (name, options) => {
        const stat = await fs.lstat(name, options);
        if (coarseTime) stat.ctimeNs = (stat.ctimeNs / 1000000n) * 1000000n;
        return stat;
    }, rename: () => {
        assert.fail("Replacement must use the Obsidian adapter");
    }};
    const platform = {isDesktopApp:true};
    const {Local} = load("local", {obsidian:{Platform:platform,FileSystemAdapter},fs:{promises:native}});
    const app = {vault:{configDir:"settings",adapter}};
    const cache = new Map();
    const local = new Local(app, undefined, cache);
    await adapter.mkdir("settings");
    await adapter.writeBinary("settings/config.json",bytes("private").buffer);
    await local.write("notes/a.bin",bytes("first"),undefined,signal);
    const fixedTime = new Date("2025-01-01T00:00:00Z");
    await fs.utimes(abs("notes/a.bin"), fixedTime, fixedTime);
    reads = listings = 0;
    const first = (await local.scan(signal)).get("notes/a.bin");
    assert.equal(reads, 1);
    assert.equal(listings, 2);
    const canCache = cache.has("notes/a.bin");
    reads = listings = 0;
    assert.deepEqual([...await new Local(app, undefined, cache).scan(signal)], [["notes/a.bin", first]]);
    assert.equal(reads, canCache ? 0 : 1);
    assert.equal(listings, 2);
    // Uncertain timestamp precision and mobile adapters always read.
    coarseTime = true;
    reads = 0;
    await local.scan(signal);
    await local.scan(signal);
    assert.equal(reads, 2);
    assert.equal(cache.size, 0);
    coarseTime = false;
    platform.isDesktopApp = false;
    reads = 0;
    await local.scan(signal);
    await local.scan(signal);
    assert.equal(reads, 2);
    platform.isDesktopApp = true;
    await local.scan(signal);
    const oldStat = await fs.stat(abs("notes/a.bin"));
    await fs.writeFile(abs("notes/a.bin"), "other");
    await fs.utimes(abs("notes/a.bin"), oldStat.atime, oldStat.mtime);
    const modified = (await local.scan(signal)).get("notes/a.bin");
    assert.notEqual(modified.hash, first.hash);
    assert.equal(modified.size, first.size);
    assert.equal(modified.mtime, first.mtime);
    await assert.rejects(local.remove("notes/a.bin", first, signal), /changed/);
    await fs.writeFile(abs("notes/a.bin"), "first");
    await local.write("notes/a.bin",bytes("second"),first,signal);
    assert.equal(new TextDecoder().decode(await local.read("notes/a.bin",signal)),"second");
    await assert.rejects(local.write("notes/a.bin",bytes("stale"),first,signal), /changed/);
    const second = (await local.scan(signal)).get("notes/a.bin");
    locked = true;
    await assert.rejects(local.write("notes/a.bin",bytes("locked"),second,signal), {
        message: "Unable to commit the local download. Close any apps using the file, check vault write access, and try a fresh sync preview."
    });
    assert.equal(new TextDecoder().decode(await local.read("notes/a.bin",signal)),"second");
    assert.deepEqual(await adapter.list("notes"), {files:["notes/a.bin"], folders:[]});
    // A locked original stays untouched on mobile too.
    platform.isDesktopApp = false;
    await assert.rejects(local.write("notes/a.bin",bytes("mobile"),second,signal), /Unable to commit/);
    assert.equal(new TextDecoder().decode(await local.read("notes/a.bin",signal)),"second");
    assert.deepEqual(await adapter.list("notes"), {files:["notes/a.bin"], folders:[]});
    locked = false;
    await local.write("notes/a.bin",bytes("mobile"),second,signal);
    assert.equal(new TextDecoder().decode(await local.read("notes/a.bin",signal)),"mobile");
    assert.deepEqual(await adapter.list("notes"), {files:["notes/a.bin"], folders:[]});
    platform.isDesktopApp = true;
    await assert.rejects(local.write("SETTINGS/a.md",bytes("private"),undefined,signal), /Excluded/);
    await fs.symlink(abs("settings/config.json"),abs("link.md"));
    await assert.rejects(local.scan(signal), /Symbolic links/);
    await fs.unlink(abs("link.md"));
    const completedCache = new Map(cache);
    const aborted = new AbortController();
    aborted.abort();
    await assert.rejects(local.scan(aborted.signal), /cancelled/);
    assert.deepEqual(cache, completedCache);
    await fs.writeFile(abs("notes/A.bin"), "alias");
    if ((await adapter.list("notes")).files.length === 2) {
        await assert.rejects(local.scan(signal), /Conflicting/);
        await fs.unlink(abs("notes/A.bin"));
    }
    await fs.unlink(abs("notes/a.bin"));
    assert.equal((await local.scan(signal)).size, 0);
    assert.equal(cache.size, 0);
});


test("deferred paths retain the prior baseline while independent changes reconcile first", async () => {
    const {local, remote, archive, engine} = setup();
    await local.set("a-conflict.md", "original");
    await apply(engine, await engine.preview(false, signal));
    const prior = archive.baseline.get("a-conflict.md");
    await local.set("a-conflict.md", "local edit");
    await remote.set("a-conflict.md", "remote edit");
    await local.set("z-independent.md", "new");
    const preview = await engine.preview(false,signal);
    await engine.apply(preview,false,30,signal,()=>{},new Map([["a-conflict.md","defer"]]));
    assert.deepEqual(archive.baseline.get("a-conflict.md"),prior);
    assert.ok(archive.baseline.has("z-independent.md"));
    assert.equal(new TextDecoder().decode(await remote.read("a-conflict.md")),"remote edit");
    const next = await engine.preview(false,signal);
    assert.equal(next.steps.find(s=>s.path==="a-conflict.md").conflict,true);
    await local.set("b-independent.md","more");
    const selected = await engine.preview(false,signal);
    await engine.apply(selected,false,30,signal,()=>{},new Map([["a-conflict.md","local"]]));
    const writes = archive.events.filter(e=>e.outcome!=="skip").slice(-2);
    assert.deepEqual(writes.map(e=>e.path),["b-independent.md","a-conflict.md"]);
    assert.ok(archive.backups.some(([path,value])=>path==="a-conflict.md" && value==="remote edit"));
});

test("manual redirect can reverse an ordinary overwrite or deletion and preserves losing content", async () => {
    const {local,remote,archive,engine} = setup();
    await local.set("overwrite.md","before");
    await local.set("restore.md","keep");
    await apply(engine,await engine.preview(false,signal));
    await local.set("overwrite.md","local edit");
    remote.files.delete("restore.md");
    const plan = await engine.preview(false,signal);
    await engine.apply(plan,false,30,signal,()=>{},new Map([["overwrite.md","remote"],["restore.md","local"]]));
    assert.equal(new TextDecoder().decode(await local.read("overwrite.md")),"before");
    assert.equal(new TextDecoder().decode(await remote.read("restore.md")),"keep");
    assert.deepEqual(archive.backups,[["overwrite.md","local edit"]]);
});

test("cannot choose absent side for new files or concurrent edits; validates private preview", async () => {
    const {local,remote,engine} = setup();
    await local.set("edit.md","prior");
    await apply(engine,await engine.preview(false,signal));
    await local.set("edit.md","new");
    remote.files.delete("edit.md");
    await local.set("first.md","new");
    const plan = await engine.preview(false,signal);
    for (const file of ["first.md","edit.md"]) {
        // Caller-visible data must not disable the private precondition.
        plan.steps.find(s=>s.path===file).action="delete-local";
        await assert.rejects(engine.apply(plan,false,30,signal,()=>{},new Map([[file,"remote"]])),/missing file/);
    }
    await assert.rejects(engine.apply(plan,false,30,signal,()=>{},new Map([["absent.md","defer"]])),/does not belong/);
    await engine.apply(plan,false,30,signal,()=>{});
    assert.equal(new TextDecoder().decode(await remote.read("first.md")),"new");
    assert.equal(new TextDecoder().decode(await remote.read("edit.md")),"new");
});

test("confirmation follows selected mutation count and selection is captured before async work",async () => {
    const {local, remote, archive, engine} = setup();
    for(let i=0;i<20;i++) await local.set(String(i),"new");
    const plan = await engine.preview(false,signal);
    const choices = new Map([["0","defer"]]);
    assert.equal(plan.large,true);
    assert.equal(requiresConfirmation(plan,choices),false);
    const syncing = engine.apply(plan,false,30,signal,()=>{},choices);
    choices.clear();
    await syncing;
    assert.equal(remote.files.size,19);
    assert.ok(!archive.baseline.has("0"));
    // All deferred still performs retention housekeeping.
    const pending = await engine.preview(false,signal);
    const before = archive.prunes;
    await engine.apply(pending,false,30,signal,()=>{},new Map([["0","defer"]]));
    assert.equal(archive.prunes,before+1);
});

test("deletion percentage threshold follows selected actions", async () => {
    const {local,remote,engine} = setup();
    for(let i=0;i<8;i++) await local.set(String(i),"new");
    await apply(engine,await engine.preview(false,signal));
    local.files.delete("0");
    local.files.delete("1");
    const plan = await engine.preview(false,signal);
    assert.equal(requiresConfirmation(plan,new Map()),true);
    const choices = new Map([["0","remote"]]);
    assert.equal(requiresConfirmation(plan,choices),false);
    await engine.apply(plan,false,30,signal,()=>{},choices);
    assert.ok(local.files.has("0"));
    assert.ok(!remote.files.has("1"));
});

test("comparison checks eligible size, type, encoding and private preconditions", async () => {
    const {local,remote,engine,archive} = setup();
    for(const path of ["note.md","image.png","large.txt","invalid.txt"]) {
        await local.set(path,"L");
        await remote.set(path,"R");
    }
    await local.set("large.txt","x".repeat(65537));
    local.files.get("invalid.txt").data = new Uint8Array([255]);
    const plan = await engine.preview(false,signal);
    assert.deepEqual(await engine.compare(plan,"note.md",signal),{local:"L",remote:"R"});
    for(const path of ["image.png","large.txt","invalid.txt","absent.md"]) {
        await assert.rejects(engine.compare(plan,path,signal),/Text comparison/);
    }
    await local.set("note.md","changed");
    await assert.rejects(engine.compare(plan,"note.md",signal),/changed/);
    assert.equal(archive.baseline.size,0);
});

test("cancellation of a selected sync leaves deferred and unapplied paths untouched",async () => {
    const {local,remote,engine,archive} = setup();
    await local.set("a.md","new");
    await local.set("b.md","new");
    const plan = await engine.preview(false,signal);
    const cancel = new AbortController();
    await assert.rejects(engine.apply(plan,false,30,cancel.signal,progress=>{
        if(progress.path==="b.md") cancel.abort();
    },new Map([["a.md","defer"]])),/cancelled/);
    assert.equal(remote.files.size,0);
    assert.equal(archive.baseline.size,0);
});

test("recovery runs before each plan and aborts apply before scanning or pruning on failure", async () => {
    const {local, remote, engine, archive} = setup();
    const events = [];
    local.recover = async life => { assert.equal(life, signal); events.push("recover"); };
    for (const [name, store] of [["local", local], ["remote", remote]]) {
        const scan = store.scan.bind(store);
        store.scan = () => { events.push(name); return scan(); };
    }
    await remote.set("file.md", "new");
    const plan = await engine.preview(false, signal);
    assert.deepEqual(events, ["recover", "local", "remote"]);
    local.recover = async () => { events.push("blocked"); throw new Error("recovery blocked"); };
    await assert.rejects(apply(engine, plan), /recovery blocked/);
    await assert.rejects(engine.preview(false, signal), /recovery blocked/);
    assert.deepEqual(events, ["recover", "local", "remote", "blocked", "blocked"]);
    assert.equal(archive.prunes, undefined);
    assert.equal(local.files.size, 0);
});

test("local metadata uses the desktop runtime regardless of UI mode", async () => {
    let reads = 0;
    const adapter = {
        getBasePath: () => "/vault",
        list: async () => ({files: ["note.md"], folders: []}),
        stat: async path => path ? {type: "file", size: 3, mtime: 1000} : {type: "folder"},
        readBinary: async () => { reads++; return bytes("abc").buffer; },
    };
    const app = {vault: {adapter, configDir: ".obsidian"}};
    const cache = new Map();
    let link = false;
    const fs = {promises: {lstat: async path => {
        assert.equal(path, "/vault/note.md");
        return {
            isSymbolicLink: () => link, isFile: () => true, dev: 1n, ino: 2n, size: 3n,
            mtimeNs: 1000000000n, ctimeNs: 1000000001n,
        };
    }}};
    const desktop = load("local", {obsidian: {Platform: {isDesktop: false, isDesktopApp: true}}, fs});
    const local = new desktop.Local(app, undefined, cache);
    await local.scan(signal);
    await local.scan(signal);
    assert.equal(reads, 1);
    assert.equal(local.cacheHits, 1);
    link = true;
    await assert.rejects(local.scan(signal), /Symbolic links/);

    // No fs mock: even a lazy require would fail when running in mobile desktop UI.
    const mobile = load("local", {obsidian: {Platform: {isDesktop: true, isDesktopApp: false}}});
    const mobileLocal = new mobile.Local(app, undefined, cache);
    await mobileLocal.scan(signal);
    await mobileLocal.scan(signal);
    assert.equal(reads, 3);
    assert.equal(mobileLocal.cacheHits, 0);
    assert.equal(cache.size, 0);
});

test("both sides are scanned together after local recovery", async () => {
    const { local, remote, engine } = setup();
    await local.set("note.md", "text");
    const events = [];
    local.recover = async () => {
        await new Promise(resolve => setTimeout(resolve, 5));
        events.push("recovered");
    };
    let arrive;
    const arrived = new Promise(resolve => { arrive = resolve; });
    for (const [name, store] of [["local", local], ["remote", remote]]) {
        const scan = store.scan.bind(store);
        store.scan = async life => {
            events.push(name);
            if (events.length === 3) arrive();
            await arrived; // Each scan waits for the other to start.
            return scan(life);
        };
    }
    const plan = await engine.preview(false, signal);
    assert.deepEqual(events, ["recovered", "local", "remote"]);
    assert.deepEqual(plan.steps.map(step => step.action), ["upload"]);
});

test("cancelling while the baseline loads starts no scan", async () => {
    const { local, remote, archive, engine } = setup();
    const controller = new AbortController();
    const snapshot = archive.snapshot.bind(archive);
    archive.snapshot = async () => { controller.abort(); return snapshot(); };
    local.scan = remote.scan = async () => assert.fail("must not scan");
    await assert.rejects(engine.preview(false, controller.signal), /Sync cancelled/);
});

for (const cause of ["local", "remote", "cancellation"]) {
    test(`a scan stopped by ${cause} settles both sides and keeps the first error`, async () => {
        const { local, remote, engine } = setup();
        const controller = new AbortController();
        const settled = [];
        for (const [name, store] of [["local", local], ["remote", remote]]) {
            store.scan = async life => {
                if (name === cause) {
                    settled.push(name);
                    throw new Error("first failure");
                }
                while (!life.aborted) await new Promise(resolve => setTimeout(resolve, 1));
                await new Promise(resolve => setTimeout(resolve, 10));
                settled.push(name);
                throw new Error("stopped late");
            };
        }
        if (cause === "cancellation") setTimeout(() => controller.abort(), 5);
        await assert.rejects(engine.preview(false, controller.signal),
            cause === "cancellation" ? /Sync cancelled/ : /first failure/);
        assert.equal(settled.length, 2, "no scan is left running");
        // The scope is free again for another preview.
        local.scan = remote.scan = async () => new Map();
        assert.equal((await engine.preview(false, signal)).steps.length, 0);
    });
}

test("matching paths share one checkpoint and one history entry before separate mutations", async () => {
    const { local, remote, archive, engine } = setup();
    for (const name of ["x.md", "y.md", "z.md"]) {
        await local.set(name, "same");
        await remote.set(name, "same");
    }
    await apply(engine, await engine.preview(false, signal));
    assert.equal(archive.baseline.size, 3);
    assert.equal(archive.saves, 1);
    assert.equal(archive.events.length, 1);
    assert.equal(archive.events[0].path, "x.md");
    assert.match(archive.events[0].reason, /3 paths/);

    await local.set("x.md", "same update");
    await remote.set("x.md", "same update");
    local.files.delete("y.md");
    remote.files.delete("y.md");
    await local.set("a.md", "upload");
    await remote.set("b.md", "download");
    await apply(engine, await engine.preview(false, signal));
    assert.equal(archive.saves, 4);
    assert.equal(archive.events[1].outcome, "skip");
    // Separate changes run in parallel and can finish in either order.
    assert.deepEqual(archive.events.slice(2).map(e => e.outcome).sort(), ["download", "upload"]);
    assert.match(archive.events[1].reason, /2 paths/);
    assert.equal(archive.baseline.has("y.md"), false);
    assert.equal(archive.baseline.get("x.md").hash, (await version(bytes("same update"), null)).hash);
    assert.equal(archive.baseline.size, 4);
});

test("stable baseline skips rescans, retains housekeeping and consumes the plan", async () => {
    const { local, remote, archive } = setup();
    let scans = 0, flushes = 0;
    const engine = new Engine(local, remote, archive, undefined, async () => scans++, async () => flushes++);
    await local.set("a", "same");
    await remote.set("a", "same");
    await apply(engine, await engine.preview(false, signal));
    assert.equal(scans, 2);
    const steady = await engine.preview(false, signal);
    steady.steps[0].action = "upload";
    await apply(engine, steady);
    assert.equal(scans, 3);
    assert.equal(archive.prunes, 2);
    assert.equal(archive.saves, 1);
    assert.equal(flushes, 0);
    await assert.rejects(apply(engine, steady), /fresh/);
});

test("agreed updates must revalidate before a batch save and honor cancellation", async () => {
    const { local, remote, archive, engine } = setup();
    await local.set("a", "same");
    await remote.set("a", "same");
    const stale = await engine.preview(false, signal);
    await remote.set("a", "later");
    await assert.rejects(apply(engine, stale), /changed/);
    await remote.set("a", "same");
    const cancel = new AbortController();
    await assert.rejects(engine.apply(await engine.preview(false, signal), true, 30, cancel.signal,
        () => cancel.abort()), /cancelled/i);
    assert.equal(archive.saves, 0);
    assert.equal(archive.events.length, 0);
});

test("verified remote changes share one cache flush and still recheck each source", async () => {
    const { local, remote, archive } = setup();
    let flushes = 0;
    const engine = new Engine(local, remote, archive, undefined, undefined, async () => flushes++);
    for (const name of ["a", "b"]) await local.set(name, "data");
    remote.write = async function (...args) {
        await Store.prototype.write.call(this, ...args);
        return "verified";
    };
    await apply(engine, await engine.preview(false, signal));
    assert.equal(flushes, 1);
    assert.equal(remote.reads, 2);
    assert.equal(local.reads, 6);
    local.files.delete("b");
    remote.remove = async path => {
        remote.files.delete(path);
        await local.set(path, "unexpected change");
        return "verified";
    };
    await assert.rejects(apply(engine, await engine.preview(false, signal)), /changed/);
    assert.ok(archive.baseline.has("b"));
    assert.equal(flushes, 1);
});

test("only new downloads reuse the immediately preceding source read", async () => {
    const { local, remote, archive, engine } = setup();
    await remote.set("a.md", "new");
    await apply(engine, await engine.preview(false, signal));
    assert.equal(remote.reads, 2);
    assert.equal(local.reads, 2);
    assert.equal(archive.backups.length, 0);
    await remote.set("a.md", "updated");
    await apply(engine, await engine.preview(false, signal));
    assert.equal(remote.reads, 5);
    assert.deepEqual(archive.backups, [["a.md", "new"]]);
});

for (const desktop of [true, false]) {
    test(`local scans bound parallel reads and bytes on ${desktop ? "desktop" : "mobile"}`, async () => {
        const mib = 1024 * 1024;
        const sizes = new Map(Array.from({length: 40}, (_, i) => [`small-${i}.md`, 1]));
        for (const [name, size] of [["a.bin", 10], ["b.bin", 10], ["c.bin", 10], ["d.bin", 30], ["e.bin", 1]]) sizes.set(name, size * mib);
        let count = 0, held = 0, peak = 0, started = 0, failing = false;
        const adapter = {
            stat: async path => path ? {type: "file", size: sizes.get(path), mtime: 1} : {type: "folder"},
            list: async () => ({files: [...sizes.keys()], folders: []}),
            readBinary: async path => {
                const size = sizes.get(path);
                started++; count++; held += size;
                peak = Math.max(peak, count);
                assert.ok(held <= 24 * mib || count === 1, "contents held by parallel reads stay bounded");
                await new Promise(resolve => setTimeout(resolve, 2));
                count--; held -= size;
                if (failing) throw new Error("unreadable");
                return new ArrayBuffer(size);
            },
        };
        // Without a base path even the desktop scan reads every file.
        const {Local} = load("local", {obsidian: {Platform: {isDesktopApp: desktop}}});
        const local = new Local({vault: {configDir: ".obsidian", adapter}});
        assert.equal((await local.scan(signal)).size, sizes.size);
        const limit = desktop ? 16 : 4;
        assert.equal(peak, limit);
        failing = true;
        started = 0;
        await assert.rejects(local.scan(signal), /unreadable/);
        assert.equal(started, limit, "no later batch starts");
        assert.equal(count, 0, "outstanding reads settle first");
        failing = false;
        assert.equal((await local.scan(signal)).size, sizes.size);
    });
}
