const { test } = require("node:test");
const assert = require("node:assert/strict");
const load = require("./load.cjs");

function fixture(t, overrides = {}) {
  const notices = [];
  const intervals = new Map();
  const timers = new Map();
  let next = 1;
  let now = 1000;
  let refreshes = 0;
  let visibleLog = "";
  class Notice {
    constructor(message, duration) {
      this.message = message;
      this.duration = duration;
      this.hidden = false;
      this.updates = 0;
      notices.push(this);
    }
    setMessage(message) {
      this.message = message;
      this.updates++;
    }
    hide() { this.hidden = true; }
  }
  const { SyncDebug } = load("debug", { obsidian: { Notice } });
  t.mock.method(Date, "now", () => now);
  t.mock.method(global, "setInterval", callback => {
    const id = next++;
    intervals.set(id, callback);
    return id;
  });
  t.mock.method(global, "clearInterval", id => intervals.delete(id));
  t.mock.method(global, "setTimeout", callback => {
    const id = next++;
    timers.set(id, callback);
    return id;
  });
  t.mock.method(global, "clearTimeout", id => timers.delete(id));
  const options = {
    debug: true, debugCountdown: true, debugLog: true, debugNotices: true,
    ...overrides,
  };
  const debug = new SyncDebug(() => options, () => {
    refreshes++;
    visibleLog = debug.text();
  });
  return {
    debug, options, notices, intervals, timers, refreshes: () => refreshes, visibleLog: () => visibleLog,
    advance(ms) { now += ms; },
    tick() { for (const callback of [...intervals.values()]) callback(); },
    expireNotices() {
      for (const [id, callback] of [...timers]) {
        timers.delete(id);
        callback();
      }
    },
  };
}

test("queued checks report their due time, latest trigger, minimum interval and visible log", t => {
  const f = fixture(t, { debugNotices: false });
  f.debug.event("Startup", "queued", 1000, false);
  assert.equal(f.debug.countdown(), "Startup check in 0s");
  f.debug.event("File change", "queued", 6000, true);
  assert.equal(f.debug.countdown(), "File change check in 5s (minimum interval)");
  assert.match(f.visibleLog(), /File change check queued in 5s/);
  assert.equal(f.intervals.size, 1);
  f.advance(2000);
  const before = f.refreshes();
  f.tick();
  assert.equal(f.debug.countdown(), "File change check in 3s (minimum interval)");
  assert.ok(f.refreshes() > before);
  f.debug.event("Foreground", "queued", 7000, false);
  assert.equal(f.debug.countdown(), "Foreground check in 4s");
  assert.equal(f.intervals.size, 1);
  f.debug.event("Foreground", "start", 3000, false);
  assert.equal(f.debug.countdown(), "");
  assert.equal(f.intervals.size, 0);
  assert.match(f.debug.text(), /Foreground check starting/);
  assert.equal(f.notices.length, 0);
});

test("busy skips retain a future countdown but expire a dropped check or replace a retry", t => {
  const f = fixture(t, { debugNotices: false });
  f.debug.event("File change", "queued", 5000, true);
  f.debug.event("Interval", "busy", 1000, false);
  assert.equal(f.debug.countdown(), "File change check in 4s (minimum interval)");
  f.advance(4000);
  f.tick();
  assert.equal(f.intervals.size, 0);
  f.debug.event("File change", "busy", 6000, true);
  assert.equal(f.debug.countdown(), "File change check in 1s (minimum interval)");
  assert.equal(f.intervals.size, 1);
  f.advance(1000);
  f.debug.event("File change", "busy", 6000, false);
  assert.equal(f.debug.countdown(), "");
  assert.equal(f.intervals.size, 0);
});

test("debug notices update one instance and expire, with repeat busy notices throttled", t => {
  const f = fixture(t);
  f.debug.event("File change", "queued", 5000, false);
  f.debug.event("File change", "queued", 5000, false);
  assert.equal(f.notices.length, 1);
  assert.equal(f.notices[0].updates, 0);
  f.debug.event("Foreground", "queued", 3000, false);
  assert.equal(f.notices.length, 1);
  assert.match(f.notices[0].message, /Foreground check queued/);
  assert.equal(f.timers.size, 1);
  f.debug.event("Interval", "busy", 1000, false);
  const updates = f.notices[0].updates;
  f.debug.event("Foreground", "busy", 1000, false);
  assert.equal(f.notices[0].updates, updates);
  f.expireNotices();
  assert.equal(f.notices[0].hidden, true);
  f.advance(5000);
  f.debug.record("Check completed.", true);
  assert.equal(f.notices.length, 2);
  f.debug.reset();
  assert.equal(f.notices[1].hidden, true);
  assert.equal(f.timers.size, 0);
  assert.equal(f.intervals.size, 0);
  assert.equal(f.debug.countdown(), "");
  assert.equal(f.debug.text(), "");
});

test("the debug log is timestamped, bounded and independent of the countdown", t => {
  const f = fixture(t, { debugNotices: false });
  f.debug.event("Interval", "queued", 2000, false);
  for (let i = 1; i <= 105; i++) {
    f.advance(1000);
    f.debug.record("Result " + i);
  }
  const lines = f.debug.text().split("\n");
  assert.equal(lines.length, 100);
  assert.equal(lines[0], "1970-01-01T00:00:07.000Z Result 6");
  assert.match(lines.at(-1), /Result 105$/);
  f.debug.stopCountdown();
  assert.equal(f.intervals.size, 0);
  assert.equal(f.debug.countdown(), "");
  assert.equal(f.debug.text().split("\n").length, 100);
});

test("disabling individual options or debug entirely clears their running effects", t => {
  const f = fixture(t);
  f.debug.event("Interval", "queued", 6000, false);
  f.options.debugCountdown = false;
  f.tick();
  assert.equal(f.debug.countdown(), "");
  assert.equal(f.intervals.size, 0);
  assert.match(f.debug.text(), /Interval check queued/);
  f.options.debugNotices = false;
  f.debug.record("Complete", true);
  assert.equal(f.notices[0].hidden, true);
  assert.equal(f.timers.size, 0);
  f.options.debugLog = false;
  assert.equal(f.debug.text(), "");
  f.options.debugLog = true;
  assert.equal(f.debug.text(), "");
  f.options.debugNotices = true;
  f.options.debugCountdown = true;
  f.debug.event("Foreground", "queued", 2000, false);
  f.options.debug = false;
  f.debug.record("Not recorded", true);
  assert.equal(f.debug.text(), "");
  assert.equal(f.debug.countdown(), "");
  assert.equal(f.intervals.size, 0);
  assert.equal(f.timers.size, 0);
  assert.ok(f.notices.every(notice => notice.hidden));
});
