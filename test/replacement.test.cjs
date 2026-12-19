const { test } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs/promises");
const { tmpdir } = require("node:os");
const { join } = require("node:path");
const load = require("./load.cjs");
const { version } = load("paths");
const target = "notes/image.bin";
const journal = ".settings/pcloud-clearsync-replacement.json";
const before = Buffer.from([0, 255, 128, 0]);
const after = Buffer.from([255, 0, 128, 0]);
const edit = Buffer.from([255, 0, 129, 0]);
const signal = new AbortController().signal;

class FileSystemAdapter {}

async function fixture(t, isDesktop) {
  const root = await fs.mkdtemp(join(tmpdir(), "clearsync-replace-"));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  const abs = path => join(root, path);
  await fs.mkdir(abs(".settings"));
  await fs.mkdir(abs("notes"));
  await fs.writeFile(abs(target), before);
  const { Local } = load("local", {
    obsidian: { Platform: { isDesktopApp: isDesktop, isDesktop: !isDesktop }, FileSystemAdapter },
    fs: { promises: { lstat: fs.lstat } },
  });
  const expected = await version(Uint8Array.from(before), null);
  let offline = false;
  const adapter = Object.assign(new FileSystemAdapter(), {
    getBasePath: () => root,
    async stat(path) {
      const stat = await fs.stat(abs(path)).catch(error => {
        if (error.code !== "ENOENT") throw error;
        return null;
      });
      return stat && { type: stat.isDirectory() ? "folder" : "file", size: stat.size, mtime: stat.mtimeMs };
    },
    async exists(path) { return !!await this.stat(path); },
    async list(path) {
      const files = [], folders = [];
      for (const entry of await fs.readdir(abs(path), { withFileTypes: true })) {
        (entry.isDirectory() ? folders : files).push(path ? path + "/" + entry.name : entry.name);
      }
      return { files, folders };
    },
    async readBinary(path) { return Uint8Array.from(await fs.readFile(abs(path))).buffer; },
    async writeBinary(path, bytes) {
      if (offline) throw Error("offline");
      await fs.writeFile(abs(path), new Uint8Array(bytes), { flag: "wx" });
    },
    async rename(from, to) {
      if (offline) throw Error("offline");
      if (await this.exists(to)) throw Error("adapter refuses overwrite");
      await fs.rename(abs(from), abs(to));
      this.renamed?.(from, to);
    },
    async remove(path) {
      if (offline) throw Error("offline");
      await fs.unlink(abs(path));
    },
  });
  const local = () => new Local({ vault: { adapter, configDir: ".settings" } });
  const write = (s = signal) => local().write(target, new Uint8Array(after), expected, s);
  const recover = () => local().recover(signal);
  const contents = async () => {
    const files = {};
    for (const dir of [".settings", "notes"]) {
      for (const path of (await adapter.list(dir)).files) files[path] = await fs.readFile(abs(path));
    }
    return files;
  };
  async function interrupt(phase) {
    // Fail every subsequent mutation, including any in-process rollback.
    adapter.renamed = (from, to) => {
      if ((phase === "recorded" && to === journal) || (phase === "gap" && from === target) ||
          (phase === "installed" && to === target)) {
        offline = true;
        throw Error("interrupted");
      }
    };
    await assert.rejects(write());
    assert.ok(offline, "must reach requested interruption point");
    offline = false;
    delete adapter.renamed;
    const { id } = JSON.parse(await fs.readFile(abs(journal), "utf8"));
    return { aside: "notes/.clearsync-old-" + id, stage: "notes/.clearsync-stage-" + id };
  }
  return { abs, adapter, write, recover, contents, interrupt };
}

for (const desktop of [true, false]) {
  const platform = desktop ? "desktop" : "mobile";
  test(platform + " replaces binary content without overwriting an existing name", async t => {
    const f = await fixture(t, desktop);
    const unrelated = "notes/.clearsync-old-" + crypto.randomUUID();
    await fs.writeFile(f.abs(unrelated), edit);
    await f.write();
    await f.recover();
    assert.deepEqual(await f.contents(), { [target]: after, [unrelated]: edit });
  });

  for (const phase of ["recorded", "gap", "installed"]) {
    test(platform + " restart after " + phase + " is idempotent", async t => {
      const f = await fixture(t, desktop);
      const { aside, stage } = await f.interrupt(phase);
      const state = await f.contents();
      assert.deepEqual(state[phase === "recorded" ? target : aside], before);
      assert.deepEqual(state[phase === "installed" ? target : stage], after);
      if (phase === "gap") assert.equal(state[target], undefined);
      await f.recover();
      await f.recover();
      assert.deepEqual(await f.contents(), { [target]: phase === "installed" ? after : before });
    });
  }

  test(platform + " cancellation in the rename gap restores the original", async t => {
    const f = await fixture(t, desktop);
    const controller = new AbortController();
    f.adapter.renamed = from => { if (from === target) controller.abort(); };
    await assert.rejects(f.write(controller.signal));
    assert.ok(controller.signal.aborted);
    assert.deepEqual(await f.contents(), { [target]: before });
  });

  for (const change of ["target", "aside", "stage", "journal"]) {
    test(platform + " preserves files when " + change + " changes during interruption", async t => {
      const f = await fixture(t, desktop);
      const { aside, stage } = await f.interrupt("gap");
      const path = { target, aside, stage, journal }[change];
      await fs.writeFile(f.abs(path), edit);
      const state = await f.contents();
      await assert.rejects(f.recover());
      assert.deepEqual(await f.contents(), state);
    });
  }
}

test("an edit to the installed file prevents automatic cleanup after restart", async t => {
  const f = await fixture(t, false);
  const { aside } = await f.interrupt("installed");
  await fs.writeFile(f.abs(target), edit);
  const state = await f.contents();
  assert.deepEqual(state[aside], before);
  await assert.rejects(f.recover());
  assert.deepEqual(await f.contents(), state);
});

test("desktop recovery refuses an aside replaced by a link to identical bytes", async t => {
  const f = await fixture(t, true);
  const { aside } = await f.interrupt("gap");
  await fs.rename(f.abs(aside), f.abs("notes/other.bin"));
  await fs.symlink("other.bin", f.abs(aside));
  const state = await f.contents();
  await assert.rejects(f.recover());
  assert.deepEqual(await f.contents(), state);
  assert.ok((await fs.lstat(f.abs(aside))).isSymbolicLink());
});

test("recovery fails closed when the target has a new case alias", async t => {
  const f = await fixture(t, false);
  await f.interrupt("gap");
  await fs.writeFile(f.abs("notes/IMAGE.bin"), edit);
  const state = await f.contents();
  await assert.rejects(f.recover());
  assert.deepEqual(await f.contents(), state);
});

test("a reloaded plugin cannot recover an active replacement between renames", async t => {
  const f = await fixture(t, true);
  let concurrent;
  f.adapter.renamed = from => {
    if (from === target) concurrent = assert.rejects(f.recover(), /in progress/i);
  };
  await f.write();
  assert.ok(concurrent);
  await concurrent;
  await f.recover();
  assert.deepEqual(await f.contents(), { [target]: after });
});

test("an unexpected file created in the gap is never overwritten by stage or rollback", async t => {
  const f = await fixture(t, false);
  const rename = f.adapter.rename;
  f.adapter.rename = async (from, to) => {
    await rename.call(f.adapter, from, to);
    if (from === target) await fs.writeFile(f.abs(target), edit);
  };
  await assert.rejects(f.write());
  const state = await f.contents();
  const {id} = JSON.parse(state[journal]);
  assert.deepEqual(state[target], edit);
  assert.deepEqual(state["notes/.clearsync-old-" + id], before);
  assert.deepEqual(state["notes/.clearsync-stage-" + id], after);
  await assert.rejects(f.recover());
  assert.deepEqual(await f.contents(), state);
});
