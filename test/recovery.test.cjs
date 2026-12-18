const {test} = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs/promises");
const os = require("node:os");
const path = require("node:path");
const load = require("./load.cjs");
const {Archive} = load("archive", {obsidian:{Platform:{isDesktop:false}}});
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
    const app = {vault:{configDir:".obsidian", adapter}};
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
    await assert.rejects(archive.backup("another.md", new Uint8Array([2]), "overwrite"), /storage limit/);
    assert.equal(await archive.available(id), true);
    assert.equal((await archive.history()).length, 1);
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
