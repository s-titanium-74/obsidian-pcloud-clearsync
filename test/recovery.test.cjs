const {test} = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs/promises");
const os = require("node:os");
const path = require("node:path");
const load = require("./load.cjs");
const {Archive} = load("archive", {obsidian:{Platform:{isDesktopApp:false}}});
const {version} = load("paths");

async function fixture(t) {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), "clearsync-recovery-"));
    t.after(() => fs.rm(root, {recursive:true, force:true}));
    await fs.mkdir(path.join(root, ".obsidian"));
    const absolute = p => path.join(root, p);
    const adapter = {
        exists: async p => fs.access(absolute(p)).then(() => true, () => false),
        mkdir: p => fs.mkdir(absolute(p)),
        stat: async p => {
            const stat = await fs.stat(absolute(p)).catch(e => {
                if (e.code !== "ENOENT") throw e;
                return null;
            });
            return stat && {type:stat.isDirectory() ? "folder" : "file", size:stat.size, mtime:stat.mtimeMs};
        },
        list: async p => {
            const entries = await fs.readdir(absolute(p), {withFileTypes:true});
            const relative = entry => p ? p + "/" + entry.name : entry.name;
            return {files:entries.filter(e => e.isFile()).map(relative), folders:entries.filter(e => e.isDirectory()).map(relative)};
        },
        read: p => fs.readFile(absolute(p), "utf8"),
        readBinary: async p => Uint8Array.from(await fs.readFile(absolute(p))).buffer,
        write: (p, data) => fs.writeFile(absolute(p), data),
        writeBinary: (p, data) => fs.writeFile(absolute(p), new Uint8Array(data)),
        rename: (p, dest) => fs.rename(absolute(p), absolute(dest)),
        remove: p => fs.unlink(absolute(p)),
        rmdir: (p, recursive) => fs.rm(absolute(p), {recursive}),
    };
    const app = require("./vault.cjs")(adapter);
    const archive = new Archive(app, "test scope");
    return {app, adapter, archive, absolute};
}

test("preview snapshot is read-only; state generations survive interrupted staging and isolate scopes", async t => {
    const {app, adapter, archive} = await fixture(t);
    assert.equal((await archive.snapshot()).size, 0);
    assert.deepEqual(await adapter.list(".obsidian"), {files:[], folders:[]});
    const initial = new Map([["note.md", await version(new Uint8Array([7]), null)]]);
    await archive.save(initial);
    const rename = adapter.rename;
    adapter.rename = async () => { throw new Error("interrupted"); };
    await assert.rejects(archive.save(new Map()), /interrupted/);
    assert.deepEqual(await archive.snapshot(), initial);
    adapter.rename = rename;
    await archive.save(new Map());
    assert.equal((await archive.snapshot()).size, 0);
    assert.equal((await new Archive(app, "other scope").snapshot()).size, 0);
});

test("verified backup survives history interruption and restores a separate file without changing source", async t => {
    const {archive, adapter} = await fixture(t);
    await adapter.write("note.md", "original");
    const bytes = new TextEncoder().encode("backup");
    const id = await archive.backup("note.md", bytes, "conflict");
    assert.equal((await archive.history())[0].backup, id);
    const recovered = await archive.restore(id, new AbortController().signal);
    assert.notEqual(recovered, "note.md");
    assert.equal(await adapter.read(recovered), "backup");
    assert.equal(await adapter.read("note.md"), "original");
    const [scope] = (await adapter.list(".obsidian/pcloud-clearsync-archive")).folders;
    await adapter.write(scope + "/" + id + "/data", "corrupt");
    await assert.rejects(archive.restore(id, new AbortController().signal), /integrity/);
});

test("failed backup cannot be restored or published", async t => {
    const {archive, adapter} = await fixture(t);
    const write = adapter.writeBinary;
    adapter.writeBinary = async (p) => write(p, new Uint8Array([2]).buffer);
    await assert.rejects(archive.backup("note.md", new Uint8Array([1]), "delete"), /integrity/);
    assert.deepEqual(await archive.history(), []);
});

test("retention keeps the cutoff boundary and preserves history after expiry", async t => {
    const {archive} = await fixture(t);
    const actualNow = Date.now;
    const creation = actualNow();
    Date.now = () => creation;
    try {
        const id = await archive.backup("note.md", new Uint8Array([1]), "delete");
        Date.now = () => creation + 30*86400000;
        const records = archive.records.bind(archive);
        let historyReads = 0;
        archive.records = files => { historyReads++; return records(files); };
        await archive.prune(30);
        assert.equal(historyReads, 0);
        assert.equal(await archive.available(id), true);
        Date.now = () => creation + 30*86400000 + 1;
        await archive.prune(30);
        assert.equal(historyReads, 1);
        assert.equal(await archive.available(id), false);
        assert.equal((await archive.history())[0].backup, id);
    } finally { Date.now = actualNow; }
});

test("backup capacity stops new writes and keeps prior backups", async t => {
    const {archive, adapter} = await fixture(t);
    const id = await archive.backup("note.md", new Uint8Array([1]), "delete");
    const stat = adapter.stat;
    adapter.stat = async p => p.endsWith(id + "/data")
        ? {type:"file", size:1024*1024*1024, mtime:0}
        : stat(p);
    assert.deepEqual(await archive.usage(), {bytes: 1024*1024*1024, limit: 1024*1024*1024});
    // Each apply starts with housekeeping, which measures again.
    await archive.prune(30);
    await assert.rejects(archive.backup("another.md", new Uint8Array([2]), "overwrite"), /storage limit/);
    assert.equal(await archive.available(id), true);
    assert.equal((await archive.history()).length, 1);
});

test("backup usage is measured once per apply and again after pruning or a failed backup", async t => {
    const {archive, adapter} = await fixture(t);
    for (let i = 0; i < 5; i++) await archive.backup("note.md", new Uint8Array([i]), "overwrite");
    const stat = adapter.stat;
    let stats = 0;
    let size;
    adapter.stat = async p => {
        if (p.endsWith("/data")) stats++;
        const result = await stat(p);
        return result && size !== undefined ? {...result, size} : result;
    };
    await archive.prune(30);
    for (let i = 0; i < 3; i++) await archive.backup("note.md", new Uint8Array([i]), "overwrite");
    assert.equal(stats, 5, "only the first backup measures existing data");

    // A partial backup still counts toward the limit.
    const write = adapter.writeBinary;
    adapter.writeBinary = async (p, data) => { await write(p, data.slice(0, 1)); throw new Error("disk full"); };
    await assert.rejects(archive.backup("note.md", new Uint8Array([1, 2]), "overwrite"), /disk full/);
    adapter.writeBinary = write;
    stats = 0;
    size = 1024 * 1024 * 1024 / 9;
    await assert.rejects(archive.backup("note.md", new Uint8Array([1]), "overwrite"), /storage limit/);
    assert.equal(stats, 9, "includes the abandoned staging directory");

    // New backups accumulate without another measurement and cannot pass the limit together.
    size = (1024 * 1024 * 1024 - 2) / 9;
    await archive.prune(30);
    await archive.backup("note.md", new Uint8Array([1]), "overwrite");
    await archive.backup("note.md", new Uint8Array([2]), "overwrite");
    await assert.rejects(archive.backup("note.md", new Uint8Array([3]), "overwrite"), /storage limit/);
});

test("backup usage counts capacity-consuming staged data, isolates scopes, and creates nothing", async t => {
    const {app, archive, adapter} = await fixture(t);
    const limit = 1024*1024*1024;
    assert.deepEqual(await archive.usage(), {bytes: 0, limit});
    assert.deepEqual(await adapter.list(".obsidian"), {files:[], folders:[]});
    await archive.backup("note.md", new Uint8Array([1, 2]), "delete");
    const write = adapter.writeBinary;
    adapter.writeBinary = async p => write(p, new Uint8Array([3, 4, 5]).buffer);
    await assert.rejects(archive.backup("next.md", new Uint8Array([1]), "overwrite"), /integrity/);
    assert.deepEqual(await archive.usage(), {bytes: 5, limit});
    assert.deepEqual(await new Archive(app, "other").usage(), {bytes: 0, limit});
});

test("damaged committed state stops planning instead of appearing empty", async t => {
    const {archive, adapter} = await fixture(t);
    await archive.save(new Map([["note.md", await version(new Uint8Array([1]), null)]]));
    const [scope] = (await adapter.list(".obsidian/pcloud-clearsync-archive")).folders;
    const [state] = (await adapter.list(scope)).files;
    const parsed = JSON.parse(await adapter.read(state));
    parsed.entries = [];
    await adapter.write(state, JSON.stringify(parsed));
    await assert.rejects(archive.snapshot(), /integrity/);
});

test("bounded checkpoints replay edits and deletions and survive interruption and compaction", async t => {
    const {app, archive, adapter} = await fixture(t);
    const initial = await version(new Uint8Array([1]), null);
    const changed = await version(new Uint8Array([2]), null);
    const snapshot = new Map(Array.from({length: 300}, (_, i) => [i + ".md", initial]));
    const restart = () => new Archive(app, archive.scope).snapshot();
    await archive.save(snapshot);
    snapshot.delete("1.md");
    await archive.save(snapshot, "1.md");
    snapshot.set("2.md", changed);
    await archive.save(snapshot, "2.md");
    assert.deepEqual(await restart(), snapshot);
    const [dir] = (await adapter.list(".obsidian/pcloud-clearsync-archive")).folders;
    const states = async () => (await adapter.list(dir)).files.filter(f => f.endsWith(".json")).sort();
    const [base, delta] = await states();
    assert.ok((await adapter.read(delta)).length < (await adapter.read(base)).length / 10);
    for (const file of [base, delta]) {
        const text = await adapter.read(file);
        const state = JSON.parse(text);
        if (state.format === 1) state.entries.pop();
        else state.changes.pop();
        await adapter.write(file, JSON.stringify(state));
        await assert.rejects(restart(), /integrity/);
        await adapter.write(file, text);
    }
    for (let i = 3; i <= 129; i++) {
        snapshot.set(i + ".md", changed);
        await archive.save(snapshot, i + ".md");
    }
    assert.equal((await states()).length, 1);
    assert.deepEqual(await restart(), snapshot);
    const committed = new Map(snapshot);
    snapshot.delete("130.md");
    adapter.rename = async () => { throw new Error("interrupted"); };
    await assert.rejects(archive.save(snapshot, "130.md"), /interrupted/);
    assert.deepEqual(await restart(), committed);
});

test("an incomplete checkpoint pair cannot silently reset the sync baseline", async t => {
    const {app, archive, adapter} = await fixture(t);
    const entry = await version(new Uint8Array([9]), null);
    const files = new Map(Array.from({length: 256}, (_, i) => [i + ".md", entry]));
    await archive.save(files);
    files.set("extra.md", entry);
    await archive.save(files, "extra.md");
    const [dir] = (await adapter.list(".obsidian/pcloud-clearsync-archive")).folders;
    const [base, changes] = (await adapter.list(dir)).files.sort();
    assert.equal(JSON.parse(await adapter.read(changes)).format, 2);
    await adapter.remove(base);
    await assert.rejects(new Archive(app, archive.scope).snapshot(), /missing its base/);
});

test("fresh sync runs reuse a verified full base and retain all cumulative changes", async t => {
    const {app, archive, adapter} = await fixture(t);
    const value = await version(new Uint8Array([1]), null);
    const files = new Map(Array.from({length: 300}, (_, i) => [i + ".md", value]));
    await archive.save(files);
    const [dir] = (await adapter.list(".obsidian/pcloud-clearsync-archive")).folders;
    const [base] = (await adapter.list(dir)).files;
    for (let n = 0; n < 3; n++) {
        const run = new Archive(app, archive.scope);
        const current = await run.snapshot();
        current.delete(n + ".md");
        current.get("299.md").mtime = 100 + n;
        await run.save(current, n + ".md");
        const states = (await adapter.list(dir)).files.sort();
        assert.equal(states.length, 2);
        assert.equal(states[0], base);
        const delta = JSON.parse(await adapter.read(states[1]));
        assert.equal(delta.format, 2);
        assert.equal(delta.changes.length, n + 2);
        assert.deepEqual(await archive.snapshot(), current);
    }
    const loaded = await archive.snapshot();
    const damaged = JSON.parse(await adapter.read(base));
    damaged.entries.pop();
    await adapter.write(base, JSON.stringify(damaged));
    loaded.delete("11.md");
    await assert.rejects(archive.save(loaded, "11.md"), /integrity/);
});

test("a loaded checkpoint cannot overwrite a newer generation", async t => {
    const {archive} = await fixture(t);
    const value = await version(new Uint8Array([1]), null);
    await archive.save(new Map([["old.md", value]]));
    const stale = await archive.snapshot();
    const newer = new Map([["updated.md", value]]);
    await archive.save(newer);
    await assert.rejects(archive.save(stale, "old.md"), /changed/);
    assert.deepEqual(await archive.snapshot(), newer);
});
