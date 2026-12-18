const { test } = require("node:test");
const assert = require("node:assert/strict");
const load = require("./load.cjs");

function fixture(t) {
  const oldDocument = global.activeDocument;
  t.after(() => { global.activeDocument = oldDocument; });
  class Element {
    constructor(tag) { this.tag = tag; }
    children = [];
    listeners = new Map();
    attributes = new Map();
    addClass(...classes) { this.classes.push(...classes); }
    classes = [];
    append(...children) { this.children.push(...children); }
    setAttribute(name, value) { this.attributes.set(name, value); }
    contains(node) { return this === node || this.children.some(child => child.contains(node)); }
    addEventListener(type, callback, capture = false) { this.listeners.set(type, { callback, capture }); }
    removeEventListener(type, callback, capture = false) {
      const listener = this.listeners.get(type);
      assert.equal(listener.callback, callback);
      assert.equal(listener.capture, capture);
      this.listeners.delete(type);
    }
  }
  const notices = [];
  global.activeDocument = { createElement: tag => new Element(tag), createDocumentFragment: () => new Element("fragment") };
  class Notice {
    constructor(content, duration) {
      this.containerEl = new Element("notice");
      this.containerEl.append(...content.children);
      this.duration = duration;
      notices.push(this);
    }
    hide() { this.hidden = true; }
    emit(type, properties = {}) {
      const event = {
        target: this.containerEl,
        preventDefault() { this.prevented = true; },
        stopImmediatePropagation() { this.stopped = true; },
        ...properties,
      };
      this.containerEl.listeners.get(type)?.callback(event);
      if (type === "click" && !event.stopped) this.hide(); // Obsidian's usual click behavior
      return event;
    }
    get title() { return this.containerEl.children[0]; }
    get message() { return this.containerEl.children[1]; }
    get review() { return this.containerEl.children[2].children[0]; }
    get dismiss() { return this.containerEl.children[2].children[1]; }
  }
  const { ReviewAlerts } = load("alerts", { obsidian: { Notice } });
  const opened = [];
  const alerts = new ReviewAlerts(scope => opened.push(scope));
  return { notices, opened, alerts };
}

test("persistent alert distinguishes severity and preserves user message as text", t => {
  const { notices, alerts } = fixture(t);
  const message = '<img src=x onerror="unexpected()">';
  alerts.show("scope", "pending", message);
  const pending = notices[0];
  assert.equal(pending.duration, 0);
  assert.match(pending.title.textContent, /Review pending/);
  assert.equal(pending.message.textContent, message);
  assert.ok(pending.containerEl.classes.includes("pcloud-clearsync-alert-pending"));
  assert.equal(pending.review.textContent, "Review changes");
  assert.equal(pending.dismiss.textContent, "Dismiss");
  assert.equal(pending.containerEl.tabIndex, 0);
  assert.equal(pending.containerEl.listeners.get("click").capture, true);
  alerts.show("scope", "pending", message);
  assert.equal(notices.length, 1);
  assert.ok(!pending.hidden);
  alerts.show("scope", "conflict", "2 conflicts");
  assert.ok(pending.hidden);
  assert.equal(pending.containerEl.inert, true);
  assert.ok(notices[1].containerEl.classes.includes("pcloud-clearsync-alert-conflict"));
  assert.match(notices[1].title.textContent, /Unresolved conflicts/);
  alerts.show("scope", "error", "Try again");
  assert.ok(notices[1].hidden);
  assert.match(notices[2].title.textContent, /Sync failed/);
  assert.ok(notices[2].containerEl.classes.includes("pcloud-clearsync-alert-error"));
  alerts.clear();
  assert.ok(notices[2].hidden);
  assert.equal(notices[2].containerEl.listeners.size, 0);
});

test("review opens via content, button or keyboard without prematurely dismissing", t => {
  const { notices, opened, alerts } = fixture(t);
  alerts.show("scope", "pending", "Review pending");
  const notice = notices[0];
  const click = notice.emit("click", { target: notice.message });
  assert.ok(click.prevented && click.stopped);
  notice.emit("click", { target: notice.review });
  notice.emit("keydown", { key: "Enter" });
  notice.emit("keydown", { key: " " });
  notice.emit("keydown", { key: "Enter", repeat: true });
  notice.emit("keydown", { key: "Enter", target: notice.dismiss });
  assert.deepEqual(opened, ["scope", "scope", "scope", "scope"]);
  assert.ok(!notice.hidden);
  notice.emit("click", { target: notice.dismiss });
  assert.ok(notice.hidden);
  assert.equal(opened.length, 4);
  // A previously acknowledged alert is not recreated unless the situation changes.
  alerts.show("scope", "pending", "Review pending");
  assert.equal(notices.length, 1);
  alerts.show("scope", "pending", "More changes pending");
  assert.equal(notices.length, 2);
  alerts.clear();
  alerts.show("scope", "pending", "More changes pending");
  assert.equal(notices.length, 3);
});

test("replaced or cleared alert callbacks cannot reopen an old scope", t => {
  const { notices, opened, alerts } = fixture(t);
  alerts.show("old", "pending", "Review pending");
  const old = notices[0];
  const stale = old.containerEl.listeners.get("click").callback;
  alerts.show("new", "pending", "Review pending");
  const event = { target: old.review, preventDefault() {}, stopImmediatePropagation() {} };
  stale(event);
  assert.deepEqual(opened, []);
  assert.ok(old.hidden);
  const next = notices[1];
  next.emit("click", { target: next.review });
  assert.deepEqual(opened, ["new"]);
  const staleKey = next.containerEl.listeners.get("keydown").callback;
  alerts.clear();
  staleKey({ ...event, target: next.containerEl, key: "Enter" });
  assert.deepEqual(opened, ["new"]);
  assert.ok(next.hidden);
  alerts.clear();
});
