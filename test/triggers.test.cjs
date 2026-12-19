const { test } = require("node:test");
const assert = require("node:assert/strict");
const load = require("./load.cjs");
const platform = {isDesktop: false, isDesktopApp: false};
const { schedule } = load("triggers", {obsidian: {Platform: platform}});
const off = { startup: false, resume: false, delay: 0, interval: 0, minimum: 0 };

function fixture(t) {
  const events = new Map();
  const timers = new Map();
  const intervals = new Map();
  const visibility = new Map();
  const focus = new Map();
  let next = 1;
  let layout;
  let runs = 0;
  const runTriggers = [];
  let running = false;
  let now = 1000;
  t.mock.method(Date, "now", () => now);
  const workspaceDoc = {
    visibilityState: "visible",
    addEventListener: (name, callback) => visibility.set(name, callback),
    removeEventListener: (name, callback) => {
      if (visibility.get(name) === callback) visibility.delete(name);
    },
  };
  workspaceDoc.defaultView = {
    addEventListener: (name, callback) => focus.set(name, callback),
    removeEventListener: (name, callback) => {
      if (focus.get(name) === callback) focus.delete(name);
    },
  };
  t.after(() => { platform.isDesktop = platform.isDesktopApp = false; });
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
    workspace: { containerEl: {ownerDocument: workspaceDoc}, onLayoutReady: callback => { layout = callback; } },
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
    start: (triggers, clock, observe) => schedule(app, { ...off, ...triggers }, trigger => {
      runs++;
      runTriggers.push(trigger);
    }, () => running, clock, observe),
    ready: () => layout?.(),
    emit: (name, path, oldPath) => events.get(name)?.({ path }, oldPath),
    foreground(state) {
      workspaceDoc.visibilityState = state;
      visibility.get("visibilitychange")?.();
    },
    focus: () => focus.get("focus")?.(),
    focusEvents: focus,
    advance: duration => { now += duration; },
    fireTimers() {
      for (const [id, { callback, delay }] of [...timers]) {
        timers.delete(id);
        now += delay;
        callback();
      }
    },
    fireIntervals() {
      for (const { callback } of intervals.values()) callback();
    },
    runs: () => runs,
    busy: value => { running = value; },
    timers, intervals, events, visibility, runTriggers,
  };
}

test("disabled triggers access no Obsidian or browser lifecycle APIs", () => {
  const stop = schedule({}, off, () => assert.fail(), () => assert.fail());
  stop();
});

test("minimum automatic interval coalesces all sources and preserves the last delayed request", t => {
  const f = fixture(t);
  const clock = {};
  const stop = f.start({startup: true, resume: true, delay: 3, interval: 1, minimum: 120}, clock);
  f.ready();
  f.fireTimers();
  assert.equal(f.runs(), 1);
  f.advance(60000);
  f.fireIntervals();
  assert.equal([...f.timers.values()][0].delay, 60000);
  f.advance(1000);
  f.emit("modify", "note.md");
  assert.equal([...f.timers.values()][0].delay, 59000);
  f.foreground("visible");
  assert.equal(f.timers.size, 1);
  assert.equal([...f.timers.values()][0].delay, 59000);
  f.fireTimers();
  assert.equal(f.runs(), 2);
  f.emit("modify", "final.md");
  f.busy(true);
  f.fireTimers();
  assert.equal(f.runs(), 2);
  assert.equal(f.timers.size, 1);
  f.busy(false);
  f.fireTimers();
  assert.equal(f.runs(), 3);
  stop();
  const stopAgain = f.start({resume: true, minimum: 120}, clock);
  f.ready();
  f.foreground("visible");
  assert.equal([...f.timers.values()][0].delay, 120000);
  stopAgain();
});

test("desktop focus and visibility resume share one timer and cleanup removes both", t => {
  platform.isDesktopApp = true;
  const f = fixture(t);
  const stop = f.start({resume: true});
  f.ready();
  assert.equal(f.focusEvents.size, 1);
  f.focus();
  f.foreground("visible");
  assert.equal(f.timers.size, 1);
  f.fireTimers();
  assert.equal(f.runs(), 1);
  stop();
  assert.equal(f.focusEvents.size, 0);
  assert.equal(f.visibility.size, 0);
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

test("diagnostics report the coalesced trigger, due time, minimum interval and busy retry", t => {
  const f = fixture(t);
  const events = [];
  const stop = f.start({startup: true, resume: true, delay: 3, interval: 1, minimum: 10}, {},
    (...args) => events.push(args));
  f.ready();
  assert.deepEqual(events, [["Startup", "queued", 1000, false]]);
  f.fireTimers();
  f.advance(2000);
  f.emit("modify", "note.md");
  f.foreground("visible");
  f.busy(true);
  f.fireIntervals();
  f.fireTimers();
  assert.deepEqual(events, [
    ["Startup", "queued", 1000, false],
    ["Startup", "start", 1000, false],
    ["File change", "queued", 11000, true],
    ["Foreground", "queued", 11000, true],
    ["Interval", "busy", 3000, false],
    ["Foreground", "busy", 12000, true],
  ]);
  f.busy(false);
  f.fireTimers();
  f.advance(12000);
  f.fireIntervals();
  f.fireTimers();
  assert.deepEqual(events.slice(-3), [
    ["Foreground", "start", 12000, true],
    ["Interval", "queued", 24000, false],
    ["Interval", "start", 24000, false],
  ]);
  assert.deepEqual(f.runTriggers, ["Startup", "Foreground", "Interval"]);
  stop();
  f.fireTimers();
  assert.equal(events.length, 9);
});

test("ordinary debounce reports its trigger and busy drops without a retry", t => {
  const f = fixture(t);
  const events = [];
  const stop = f.start({delay: 3}, {}, (...args) => events.push(args));
  f.ready();
  f.emit("modify", "note.md");
  f.fireTimers();
  f.emit("modify", "note.md");
  f.busy(true);
  f.fireTimers();
  assert.deepEqual(events, [
    ["File change", "queued", 4000, false],
    ["File change", "start", 4000, false],
    ["File change", "queued", 7000, false],
    ["File change", "busy", 7000, false],
  ]);
  assert.deepEqual(f.runTriggers, ["File change"]);
  assert.equal(f.timers.size, 0);
  stop();
});

test("a failing optional observer cannot interfere with scheduling", t => {
  const f = fixture(t);
  const stop = f.start({startup: true}, {}, () => { throw new Error("debug unavailable"); });
  f.ready();
  f.fireTimers();
  assert.equal(f.runs(), 1);
  stop();
});

test("desktop layout on a mobile runtime still uses visibility alone", t => {
  platform.isDesktop = true;
  const f = fixture(t);
  const stop = f.start({resume: true});
  f.ready();
  assert.equal(f.focusEvents.size, 0);
  f.foreground("visible");
  f.fireTimers();
  assert.equal(f.runs(), 1);
  stop();
});
