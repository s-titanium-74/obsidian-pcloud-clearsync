const vaultApp = require("./vault.cjs");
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
    obsidian: { Platform: { isDesktopApp: isDesktop, isAndroidApp: !isDesktop, isDesktop: !isDesktop }, FileSystemAdapter },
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
    read: path => fs.readFile(abs(path), "utf8"),
    write: (path, text) => fs.writeFile(abs(path), text),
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
  const app = vaultApp(adapter, ".settings");
  const local = () => new Local(app);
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
  return { abs, adapter, app, local, write, recover, contents, interrupt };
}

test("Android creates and verifies a new download when the staged rename fails", async t => {
  const f = await fixture(t, false);
  const path = "notes/new.bin";
  f.adapter.rename = async () => { throw Error("rename denied"); };
  f.app.vault.createBinary = (name, bytes) => f.adapter.writeBinary(name, bytes);
  await f.local().write(path, new Uint8Array(after), undefined, signal);
  assert.deepEqual(await f.contents(), { [target]: before, [path]: after });
});

for (const scenario of ["desktop", "cancelled", "competing file", "changed stage", "short write", "denied"]) {
  test("new download rename failure stops safely on " + scenario, async t => {
    const f = await fixture(t, scenario === "desktop");
    const path = "notes/new.bin";
    const controller = new AbortController();
    let creates = 0;
    f.adapter.rename = async stage => {
      if (scenario === "cancelled") controller.abort();
      if (scenario === "competing file") await fs.writeFile(f.abs(path), edit);
      if (scenario === "changed stage") await fs.writeFile(f.abs(stage), edit);
      throw Error("rename denied");
    };
    f.app.vault.createBinary = async name => {
      creates++;
      if (scenario === "denied") throw Error("private path");
      await fs.writeFile(f.abs(name), after.subarray(0, 1));
    };
    await assert.rejects(f.local().write(path, new Uint8Array(after), undefined, controller.signal),
      error => !error.message.includes("private path"));
    assert.equal(creates, Number(["short write", "denied"].includes(scenario)));
    const files = await f.contents();
    assert.deepEqual(files[target], before);
    if (scenario === "competing file") assert.deepEqual(files[path], edit);
    if (scenario === "changed stage") assert.deepEqual(files[Object.keys(files).find(key => key.includes(".clearsync-stage-"))], edit);
  });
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

const original = "旧版\r\n";
const updated = "新版\r\n";
async function noteFixture(t, path = "notes/a.md", desktop = true) {
  const f = await fixture(t, desktop);
  await f.adapter.remove(target);
  await f.adapter.write(path, original);
  const { vault, workspace } = f.app;
  const file = vault.getFileByPath(path);
  const leaves = [];
  workspace.getLeavesOfType = type => type === "markdown" ? leaves : [];
  const open = (text = original) => leaves.push({ view: { file, editor: { getValue: () => text } } });
  const expected = await version(new TextEncoder().encode(original), null);
  const replace = (bytes = Buffer.from(updated)) => f.local().write(path, Uint8Array.from(bytes), expected, signal);
  return { ...f, path, vault, open, replace, expected };
}

for (const [path, desktop] of [["notes/a.md", true], ["notes/B.MARKDOWN", false]]) {
  for (const opened of [false, true]) {
    test(path + " uses Vault.process when " + (opened ? "open" : "closed"), async t => {
      const f = await noteFixture(t, path, desktop);
      if (opened) f.open();
      const process = t.mock.method(f.vault, "process");
      const renames = [];
      f.adapter.renamed = (from, to) => renames.push([from, to]);
      await f.replace();
      assert.equal(process.mock.callCount(), 1);
      assert.ok(renames.every(pair => !pair.includes(path)));
      assert.deepEqual(await f.contents(), { [path]: Buffer.from(updated) });
    });
  }
}

const deferred = error => error.constructor.name === "DeferredEdit";

for (const [phase, marker] of [["stage", ".clearsync-stage-"], ["copy", ".clearsync-old-"], ["journal", journal + ".pending-"]]) {
  test("autosave during Markdown " + phase + " preparation defers only the changed note", async t => {
    const f = await noteFixture(t);
    const process = t.mock.method(f.vault, "process");
    const write = f.adapter.writeBinary;
    f.adapter.writeBinary = async (path, data) => {
      await write(path, data);
      if (path.includes(marker)) {
        await f.adapter.write(f.path, "autosaved edit");
      }
    };
    await assert.rejects(f.replace(), deferred);
    assert.equal(process.mock.callCount(), 0);
    await f.recover();
    assert.deepEqual(await f.contents(), { [f.path]: Buffer.from("autosaved edit") });
    await f.local().write("notes/other.md", new TextEncoder().encode(updated), undefined, signal);
  });
}

test("partial ENOSPC while copying the original cannot publish or block recovery", async t => {
  const f = await noteFixture(t);
  const process = t.mock.method(f.vault, "process");
  const write = f.adapter.writeBinary;
  let journalAtFailure;
  f.adapter.writeBinary = async (path, data) => {
    if (!path.includes(".clearsync-old-")) return write(path, data);
    await write(path, data.slice(0, 2));
    journalAtFailure = await f.adapter.exists(journal);
    throw new Error("ENOSPC");
  };
  await assert.rejects(f.replace(), /Local replacement failed/);
  assert.equal(journalAtFailure, false);
  assert.equal(process.mock.callCount(), 0);
  await f.recover();
  assert.deepEqual(await f.contents(), { [f.path]: Buffer.from(original) });
  f.adapter.writeBinary = write;
  await f.replace();
  assert.deepEqual(await f.contents(), { [f.path]: Buffer.from(updated) });
});

test("unsaved changes in a second tab block replacement and deletion", async t => {
  const f = await noteFixture(t);
  f.open();
  f.open("unsaved");
  await assert.rejects(f.replace(), deferred);
  await assert.rejects(f.local().remove(f.path, f.expected, signal), deferred);
  assert.deepEqual(await f.contents(), { [f.path]: Buffer.from(original) });
});

test("a newly opened dirty tab is checked inside the process callback", async t => {
  const f = await noteFixture(t);
  const process = f.vault.process;
  f.vault.process = (file, update) => {
    f.open("just typed");
    return process(file, update);
  };
  await assert.rejects(f.replace(), deferred);
  assert.deepEqual(await f.contents(), { [f.path]: Buffer.from(original) });
});

test("Markdown with invalid UTF-8 or NUL is never silently converted or renamed", async t => {
  const f = await noteFixture(t);
  await assert.rejects(f.replace([255]), deferred);
  await assert.rejects(f.replace([0]), deferred);
  assert.deepEqual(await f.contents(), { [f.path]: Buffer.from(original) });
});

for (const phase of ["original", "missing", "installed", "partial"]) {
  test("Markdown restart with " + phase + " content after an interrupted process", async t => {
    const f = await noteFixture(t);
    const remove = f.adapter.remove;
    const rename = f.adapter.rename;
    let interrupted = false;
    f.vault.process = async (file, update) => {
      const next = update(await f.adapter.read(file.path));
      if (phase === "missing") await remove(file.path);
      if (phase === "installed") await f.adapter.write(file.path, next);
      if (phase === "partial") await f.adapter.write(file.path, next.slice(0, 1));
      interrupted = true;
      f.adapter.remove = f.adapter.rename = async () => { throw Error("offline"); };
      throw Error("offline");
    };
    await assert.rejects(f.replace());
    assert.ok(interrupted);
    f.adapter.remove = remove;
    f.adapter.rename = rename;
    const state = await f.contents();
    const { id, format } = JSON.parse(state[journal]);
    assert.equal(format, 2);
    assert.deepEqual(state["notes/.clearsync-old-" + id], Buffer.from(original));
    assert.deepEqual(state["notes/.clearsync-stage-" + id], Buffer.from(updated));
    if (phase === "partial") {
      await assert.rejects(f.recover());
      assert.deepEqual(await f.contents(), state);
    } else {
      await f.recover();
      await f.recover();
      assert.deepEqual(await f.contents(), { [f.path]: Buffer.from(phase === "installed" ? updated : original) });
    }
  });
}

test("a stale process callback cannot overwrite changed content", async t => {
  const f = await noteFixture(t);
  f.vault.process = async (file, update) => {
    await f.adapter.write(file.path, "later edit");
    await f.adapter.write(file.path, update(await f.adapter.read(file.path)));
  };
  await assert.rejects(f.replace(), deferred);
  assert.deepEqual(await f.contents(), { [f.path]: Buffer.from("later edit") });
});

test("an unindexed Markdown file never falls back to rename", async t => {
  const f = await noteFixture(t);
  f.vault.getFileByPath = () => null;
  await assert.rejects(f.replace(), deferred);
  assert.deepEqual(await f.contents(), { [f.path]: Buffer.from(original) });
});

test("the process callback preserves a UTF-8 BOM in incoming bytes", async t => {
  const f = await noteFixture(t);
  const bytes = Buffer.from("\uFEFF" + updated);
  await f.replace(bytes);
  assert.deepEqual(await f.contents(), { [f.path]: bytes });
});

test("an older rename-aside record for Markdown still restores a missing original", async t => {
  const f = await noteFixture(t);
  const id = crypto.randomUUID();
  const { encodeRecord } = load("replacement");
  const record = {
    format: 1, id, path: f.path, before: f.expected,
    after: await version(new TextEncoder().encode(updated), null),
  };
  await f.adapter.rename(f.path, "notes/.clearsync-old-" + id);
  await f.adapter.write("notes/.clearsync-stage-" + id, updated);
  await f.adapter.writeBinary(journal, await encodeRecord(record));
  await f.recover();
  assert.deepEqual(await f.contents(), { [f.path]: Buffer.from(original) });
});

test("LF editor text matches CRLF disk text without normalizing the download", async t => {
  const f = await noteFixture(t);
  const before = "a\r\nb";
  const after = "one\r\ntwo";
  await f.adapter.write(f.path, before);
  f.open("a\nb");
  const expected = await version(new TextEncoder().encode(before), null);
  await f.local().write(f.path, new TextEncoder().encode(after), expected, signal);
  assert.deepEqual(await f.contents(), { [f.path]: Buffer.from(after) });
});
