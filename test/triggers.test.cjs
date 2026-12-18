const { test } = require("node:test");
const assert = require("node:assert/strict");
const load = require("./load.cjs");
const { schedule } = load("triggers");
const off = { startup: false, resume: false, delay: 0, interval: 0 };

function fixture(t) {
  const events = new Map();
  const timers = new Map();
  const intervals = new Map();
  const visibility = new Map();
  let next = 1;
  let layout;
  let runs = 0;
  let running = false;
  const originalDoc = global.document;
  global.document = {
    visibilityState: "visible",
    addEventListener: (name, callback) => visibility.set(name, callback),
    removeEventListener: (name, callback) => {
      if (visibility.get(name) === callback) visibility.delete(name);
    },
  };
  t.after(() => { global.document = originalDoc; });
  t.mock.method(global, "setTimeout", (callback, delay) => {
    const id = next++;
    timers.set(id, { callback, delay });
    return id;
  });
  t.mock.method(global, "clearTimeout", id => timers.delete(id));
  t.mock.method(global, "setInterval", (callback, delay) => {
    const id = next++;
    intervals.set(id, { callback, delay });
    return id;
  });
  t.mock.method(global, "clearInterval", id => intervals.delete(id));

  const app = {
    workspace: { onLayoutReady: callback => { layout = callback; } },
    vault: {
      configDir: "VaultSettings",
      on: (name, callback) => {
        events.set(name, callback);
        return name;
      },
      offref: name => events.delete(name),
    },
  };

  return {
    start: triggers => schedule(app, { ...off, ...triggers }, () => { runs++; }, () => running),
    ready: () => layout?.(),
    emit: (name, path, oldPath) => events.get(name)?.({ path }, oldPath),
    foreground(state) {
      global.document.visibilityState = state;
      visibility.get("visibilitychange")?.();
    },
    fireTimers() {
      for (const [id, { callback }] of [...timers]) {
        timers.delete(id);
        callback();
      }
    },
    fireIntervals() {
      for (const { callback } of intervals.values()) callback();
    },
    runs: () => runs,
    busy: value => { running = value; },
    timers, intervals, events, visibility,
  };
}

test("disabled triggers access no Obsidian or browser lifecycle APIs", () => {
  const stop = schedule({}, off, () => assert.fail(), () => assert.fail());
  stop();
});

test("startup and foreground are coalesced, visible transitions trigger, and cleanup cancels callbacks", t => {
  const f = fixture(t);
  const stop = f.start({ startup: true, resume: true });
  assert.equal(f.runs(), 0);
  assert.equal(f.visibility.size, 0);
  f.ready();
  f.foreground("visible");
  assert.equal(f.timers.size, 1);
  f.fireTimers();
  assert.equal(f.runs(), 1);
  f.foreground("hidden");
  f.fireTimers();
  assert.equal(f.runs(), 1);
  f.foreground("visible");
  f.fireTimers();
  assert.equal(f.runs(), 2);
  f.foreground("visible");
  stop();
  stop();
  f.fireTimers();
  assert.equal(f.runs(), 2);
  assert.equal(f.visibility.size, 0);
});

test("file changes debounce, hidden and configured settings paths are ignored, and busy events cannot loop", t => {
  const f = fixture(t);
  const stop = f.start({ delay: 3 });
  f.ready();
  f.emit("modify", ".obsidian/workspace.json");
  f.emit("create", "vaultsettings/config.json");
  f.emit("modify", "notes/.clearsync-stage-abc");
  assert.equal(f.timers.size, 0);

  f.emit("create", "notes/a.md");
  const initial = [...f.timers.keys()][0];
  f.emit("modify", "notes/a.md");
  assert.equal(f.timers.size, 1);
  assert.notEqual([...f.timers.keys()][0], initial);
  assert.equal([...f.timers.values()][0].delay, 3000);
  f.fireTimers();
  assert.equal(f.runs(), 1);

  f.busy(true);
  f.emit("delete", "notes/a.md");
  assert.equal(f.timers.size, 0);
  f.busy(false);
  f.emit("rename", ".hidden", "notes/a.md");
  f.busy(true);
  f.fireTimers();
  assert.equal(f.runs(), 1);
  f.busy(false);
  f.emit("rename", "notes/new.md", ".hidden");
  f.fireTimers();
  assert.equal(f.runs(), 2);
  stop();
  assert.equal(f.events.size, 0);
});

test("interval runs while layout is ready and ignores busy or disposed operations", t => {
  const f = fixture(t);
  const stop = f.start({ interval: 10, startup: true, delay: 2, resume: true });
  f.ready();
  assert.equal([...f.intervals.values()][0].delay, 600000);
  f.fireTimers();
  assert.equal(f.runs(), 1);
  f.fireIntervals();
  f.fireTimers();
  assert.equal(f.runs(), 2);
  f.busy(true);
  f.fireIntervals();
  f.fireTimers();
  assert.equal(f.runs(), 2);
  f.busy(false);
  f.fireIntervals();
  stop();
  assert.equal(f.intervals.size, 0);
  f.fireTimers();
  assert.equal(f.runs(), 2);
});

test("unloading before vault layout ready prevents all deferred trigger registration", t => {
  const f = fixture(t);
  const stop = f.start({ interval: 10, startup: true, delay: 3, resume: true });
  stop();
  f.ready();
  assert.equal(f.events.size, 0);
  assert.equal(f.visibility.size, 0);
  assert.equal(f.timers.size, 0);
  assert.equal(f.intervals.size, 0);
  assert.equal(f.runs(), 0);
});
