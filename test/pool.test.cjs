const { test } = require("node:test");
const assert = require("node:assert/strict");
const { buildSync } = require("esbuild");
const { join } = require("node:path");
globalThis.window ??= globalThis;
// One bundle keeps the error classes shared between both modules.
const { outputFiles } = buildSync({
  stdin: { contents: "export * from './pool'; export * from './api';", resolveDir: join(__dirname, "../src") },
  bundle: true, platform: "browser", format: "cjs", write: false,
});
const module_ = { exports: {} };
new Function("module", "exports", outputFiles[0].text)(module_, module_.exports);
const { pool, TransientFailure, httpFailure } = module_.exports;
const signal = () => new AbortController().signal;
const items = (...sizes) => sizes.map((size, id) => ({ id, size }));
const tick = ms => new Promise(resolve => setTimeout(resolve, ms));

test("a free slot starts the next item without waiting for a slow one", async () => {
  const finished = [];
  await pool(items(1, 1, 1, 1, 1), 2, 10, signal(), async ({ id }) => {
    await tick(id === 0 ? 60 : 5);
    finished.push(id);
  });
  assert.deepEqual(finished, [1, 2, 3, 4, 0]);
});

test("the byte limit holds across slots and a larger item runs alone", async () => {
  let bytes = 0, count = 0, peak = 0;
  await pool(items(4, 4, 4, 20, 1, 1), 6, 10, signal(), async ({ size }) => {
    bytes += size; count++;
    peak = Math.max(peak, count);
    assert.ok(bytes <= 10 || count === 1);
    await tick(2);
    bytes -= size; count--;
  });
  assert.equal(peak, 2);
});

test("transient failures reduce concurrency once per burst and recover", async () => {
  let active = 0, throttled = true;
  const peaks = [], done = new Set();
  await pool(items(1, 1, 1, 1, 1, 1, 1, 1), 6, 100, signal(), async ({ id }) => {
    active++;
    peaks.push(active);
    await tick(2);
    active--;
    if (throttled) {
      if (active === 0) throttled = false;
      throw new TransientFailure("busy");
    }
    done.add(id);
  }, 1);
  assert.equal(done.size, 8);
  assert.equal(Math.max(...peaks.slice(0, 6)), 6);
  assert.equal(Math.max(...peaks.slice(6)), 3);
});

test("permanent failure and cancellation stop new items and settle started ones", async () => {
  for (const cancelled of [false, true]) {
    const controller = new AbortController();
    let started = 0, active = 0;
    await pool(items(1, 1, 1, 1, 1), 2, 10, controller.signal, async ({ id }, inner) => {
      started++; active++;
      await tick(id === 0 ? 2 : 15);
      active--;
      if (id === 0) {
        if (!cancelled) throw new Error("permanent");
        controller.abort();
      }
      if (inner.aborted) throw new Error("stopped");
    }).then(() => assert.fail("must reject"), error => assert.match(error.message, cancelled ? /stopped/ : /permanent/));
    assert.equal(started, 2);
    assert.equal(active, 0);
  }
  // Cancelling during the pause must not start the retry.
  const controller = new AbortController();
  let attempts = 0;
  const waiting = pool(items(1), 6, 10, controller.signal, async () => {
    attempts++;
    setTimeout(() => controller.abort(), 5);
    throw new TransientFailure("busy");
  }, 60_000);
  await assert.rejects(waiting, /cancelled/);
  assert.equal(attempts, 1);
});

test("only throttling and server errors are transient", () => {
  for (const [status, code] of [[429], [500], [503], [200, 5000], [200, 5001]]) {
    assert.ok(httpFailure("x", status, code) instanceof TransientFailure, `${status} ${code}`);
  }
  for (const [status, code] of [[400], [404], [200, 1000], [200, 2009], [200, 4000], [NaN]]) {
    assert.ok(!(httpFailure("x", status, code) instanceof TransientFailure), `${status} ${code}`);
  }
});
