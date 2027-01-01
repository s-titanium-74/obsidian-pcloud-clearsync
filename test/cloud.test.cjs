const { test } = require("node:test");
const assert = require("node:assert/strict");
const load = require("./load.cjs");
const { Cloud } = load("cloud");
const { Auth } = load("auth");

const signal = () => new AbortController().signal;
const session = { region: "EU", account: "42", token: "synthetic-token" };
const json = value => new Response(JSON.stringify({ result: 0, ...value }));

test("polling validates account and region, persists only through SecretStorage, and disconnect clears", async t => {
  const oldFetch = global.fetch;
  const oldWindow = global.window;
  t.after(() => { global.fetch = oldFetch; global.window = oldWindow; });
  let saved = "";
  const app = { secretStorage: { getSecret: () => saved, setSecret: (_, value) => { saved = value; } } };
  let browserUrl;
  global.window = { setTimeout, clearTimeout, open: href => { browserUrl = new URL(href); } };
  global.fetch = async (href, options) => {
    const url = new URL(href);
    assert.equal(options.redirect, "error");
    assert.equal(url.search, "");
    if (url.pathname === "/oauth2_token") {
      assert.match(options.body.get("request_id"), /^[a-f0-9]{40}$/);
      assert.equal(options.body.get("request_id"), browserUrl.searchParams.get("request_id"));
      assert.equal(browserUrl.hostname, "my.pcloud.com");
      assert.equal(browserUrl.searchParams.get("response_type"), "poll_token");
      return url.hostname === "api.pcloud.com" ? json({ locationid: 2, access_token: "wrong-region" }) :
        json({ locationid: 2, access_token: session.token });
    }
    assert.equal(url.hostname, "eapi.pcloud.com");
    assert.equal(options.body.get("access_token"), session.token);
    return json({ userid: 42 });
  };
  const auth = new Auth(app, "test-key");
  assert.deepEqual(await auth.connect(signal()), session);
  assert.deepEqual(auth.session(), session);
  assert.equal(new Auth(app, "other-app").session(), null);
  auth.disconnect();
  assert.equal(auth.session(), null);
});

test("failed and malformed listings cannot become empty snapshots", async t => {
  const oldFetch = global.fetch;
  t.after(() => { global.fetch = oldFetch; });
  const cloud = new Cloud(session, { id: 7, path: "/root" });
  global.fetch = async () => json({ result: 2005 });
  await assert.rejects(cloud.scan(signal()), /result 2005/);
  global.fetch = async () => json({ metadata: { folderid: 7, isfolder: true } });
  await assert.rejects(cloud.scan(signal()), /incomplete/);
});

test("picker discovers the actual app-folder ID from virtual root 0 and later requests require exact IDs", async t => {
  const oldFetch = global.fetch;
  t.after(() => { global.fetch = oldFetch; });
  const requested = [];
  let responseId = 123;
  let childParent = 123;
  global.fetch = async (href, options) => {
    assert.equal(new URL(href).pathname, "/listfolder");
    requested.push(Number(options.body.get("folderid")));
    return json({ metadata: {
      folderid: responseId, isfolder: true,
      contents: [{ isfolder: true, folderid: 124, parentfolderid: childParent, name: "Nested" }],
    } });
  };
  const discovered = await Cloud.discover(session, signal());
  assert.deepEqual(discovered, {
    root: { id: 123, path: "/" },
    children: [{ id: 124, path: "/Nested" }],
  });
  const cloud = new Cloud(session, discovered.root);
  assert.deepEqual(await cloud.folders(signal()), discovered.children);
  assert.deepEqual(requested, [0, 123]);

  responseId = 125;
  childParent = 125;
  await assert.rejects(cloud.folders(signal()), /incomplete/);
  await assert.rejects(cloud.scan(signal()), /incomplete/);
  const unresolved = new Cloud(session, { id: 0, path: "/" });
  await assert.rejects(unresolved.folders(signal()), /incomplete/);
  await assert.rejects(unresolved.scan(signal()), /incomplete/);

  childParent = 0;
  await assert.rejects(Cloud.discover(session, signal()), /Invalid pCloud folder listing/);
  responseId = "125";
  await assert.rejects(Cloud.discover(session, signal()), /incomplete/);

  // Full-account grants can legitimately return folder ID 0.
  responseId = 0;
  assert.deepEqual((await Cloud.discover(session, signal())).root, { id: 0, path: "/" });
});

test("nested folder picker, recursive hashing and untrusted content host rejection", async t => {
  const oldFetch = global.fetch;
  t.after(() => { global.fetch = oldFetch; });
  const cloud = new Cloud(session, { id: 7, path: "/root" });
  const file = { fileid: 19, name: "note.md", parentfolderid: 8, isfolder: false, size: 3, hash: 5 };
  const nested = { folderid: 8, name: "nested", parentfolderid: 7, isfolder: true };
  let contentHost = "c123.pcloud.com";
  global.fetch = async (href, options) => {
    const url = new URL(href);
    assert.equal(options.redirect, "error");
    if (url.hostname === "c123.pcloud.com") {
      assert.equal(options.body, undefined);
      assert.equal(options.credentials, "omit");
      assert.equal(options.referrerPolicy, "no-referrer");
      return new Response("abc");
    }
    assert.equal(url.hostname, "eapi.pcloud.com");
    assert.equal(options.body.get("access_token"), session.token);
    const folderid = Number(options.body.get("folderid"));
    if (url.pathname === "/listfolder") {
      return json({ metadata: { folderid, isfolder: true, contents: folderid === 7 ? [nested] : [file] } });
    }
    if (url.pathname === "/getfilelink") return json({ hosts: [contentHost], path: "/private/content" });
    if (url.pathname === "/stat") return json({ metadata: file });
    throw new Error("unexpected endpoint");
  };
  assert.deepEqual(await cloud.folders(signal()), [{ id: 8, path: "/root/nested" }]);
  const result = await cloud.scan(signal());
  assert.equal(result.get("nested/note.md").hash, "ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad");
  contentHost = "c123.pcloud.com.attacker.example";
  await assert.rejects(cloud.scan(signal()), /Unsupported pCloud content host/);
});

test("staged upload verifies content, rechecks before atomic rename and supports deletion", async t => {
  const oldFetch = global.fetch;
  t.after(() => { global.fetch = oldFetch; });
  const cache = new Map();
  const cloud = new Cloud(session, { id: 0, path: "/" }, undefined, undefined, cache);
  const files = new Map();
  let listings = 0;
  let downloads = 0;
  let afterRename;
  let nextId = 10;
  let renames = 0;
  let corrupt = false;
  global.fetch = async (href, options) => {
    const url = new URL(href);
    if (url.hostname === "c42.pcloud.com") {
      downloads++;
      const file = files.get(Number(url.pathname.slice(1)));
      return new Response(file.data);
    }
    const body = options.body;
    const fileid = Number(body.get("fileid"));
    const file = files.get(fileid);
    if (url.pathname === "/listfolder") {
      listings++;
      return json({ metadata: { folderid: 0, isfolder: true, contents: [...files.values()].map(f => f.metadata) } });
    }
    if (url.pathname === "/getfilelink") return json({ hosts: ["c42.pcloud.com"], path: "/" + fileid });
    if (url.pathname === "/stat") return json({ metadata: file.metadata });
    if (url.pathname === "/uploadfile") {
      const data = new Uint8Array(await body.get("file").arrayBuffer());
      if (corrupt) data[0] ^= 255;
      const name = body.get("file").name;
      assert.match(name, /^\.clearsync-stage-/);
      assert.equal(body.get("nopartial"), "1");
      const metadata = { fileid: nextId++, parentfolderid: 0, name, isfolder: false, size: data.length,
        modified: "Tue, 01 Dec 2026 12:00:00 +0000", hash: 19 };
      files.set(metadata.fileid, { data, metadata });
      return json({ metadata: [metadata] });
    }
    if (url.pathname === "/renamefile") {
      renames++;
      const name = body.get("toname");
      const old = [...files.values()].find(f => f.metadata.name === name);
      if (old) files.delete(old.metadata.fileid);
      file.metadata.name = name;
      const response = json({ metadata: { ...file.metadata, deletedfileid: old && String(old.metadata.fileid) } });
      afterRename?.(file);
      return response;
    }
    if (url.pathname === "/deletefile") {
      files.delete(fileid);
      return json({ metadata: file.metadata });
    }
    throw new Error("unexpected endpoint");
  };
  const first = Uint8Array.of(1, 2, 3);
  const second = Uint8Array.of(4, 5, 6);
  assert.equal(await cloud.write("note.md", first, undefined, signal()), "verified");
  assert.equal(listings, 3); // stage lookup, pre-rename recheck and installed path
  assert.equal(downloads, 2);
  const expected = (await cloud.scan(signal())).get("note.md");
  assert.equal(cloud.cacheHits, 1);
  assert.equal(downloads, 2);
  await assert.rejects(cloud.write("note.md", second, undefined, signal()), /changed since planning/);
  corrupt = true;
  await assert.rejects(cloud.write("note.md", second, expected, signal()), /verification/);
  assert.equal(renames, 1);
  assert.deepEqual(await cloud.read("note.md", signal()), first);
  corrupt = false;
  listings = downloads = 0;
  assert.equal(await cloud.write("note.md", second, expected, signal()), "verified");
  assert.equal(listings, 3);
  assert.equal(downloads, 4); // both old versions, staged bytes and committed bytes
  assert.equal(renames, 2);
  assert.deepEqual(await cloud.read("note.md", signal()), second);
  await assert.rejects(cloud.remove("note.md", expected, signal()), /changed since planning/);
  const updated = (await cloud.scan(signal())).get("note.md");
  assert.equal(cloud.cacheHits, 1);
  assert.notEqual(updated.hash, expected.hash);
  assert.equal(await cloud.remove("note.md", updated, signal()), "verified");
  assert.equal(cache.size, 0);
  assert.equal(await cloud.read("note.md", signal()), null);

  // The rename acknowledged the staged ID, but another writer installed identical bytes under a new ID.
  afterRename = file => {
    files.delete(file.metadata.fileid);
    file.metadata.fileid = nextId++;
    files.set(file.metadata.fileid, file);
  };
  await assert.rejects(cloud.write("note.md", first, undefined, signal()), /identity changed/);
  assert.equal(cache.size, 0);
  await cloud.scan(signal());
  assert.equal(cloud.cacheHits, 0);
  afterRename = file => { file.data[0] ^= 255; };
  await assert.rejects(cloud.write("note.md", second, expected, signal()), /verification/);
  assert.equal(cache.size, 0);
  afterRename = file => { delete file.metadata.hash; };
  assert.equal(await cloud.write("other.md", first, undefined, signal()), "verified");
  assert.equal(cache.size, 0);
});

test("cancelled authorization rejects late regional responses and a fresh attempt uses a new ID", async t => {
  const oldFetch = global.fetch;
  const oldWindow = global.window;
  t.after(() => { global.fetch = oldFetch; global.window = oldWindow; });
  let saved = "";
  const app = { secretStorage: { getSecret: () => saved, setSecret: (_, value) => { saved = value; } } };
  const issuedIds = [];
  global.window = { setTimeout, clearTimeout, open: href => { issuedIds.push(new URL(href).searchParams.get("request_id")); } };
  const pending = [];
  global.fetch = () => new Promise(resolve => pending.push(resolve));
  const auth = new Auth(app, "test-key");
  const attempt = new AbortController();
  const started = auth.connect(attempt.signal);
  await assert.rejects(auth.connect(signal()), /already active/);
  attempt.abort();
  pending.forEach(resolve => resolve(json({ locationid: 2, access_token: "late-token" })));
  await assert.rejects(started, /cancelled/);
  assert.equal(saved, "");
  global.fetch = async href => {
    const url = new URL(href);
    return url.pathname === "/oauth2_token" ? json({ access_token: "fresh-token" }) : json({ userid: 44 });
  };
  await auth.connect(signal());
  assert.equal(issuedIds.length, 2);
  assert.notEqual(issuedIds[0], issuedIds[1]);
  assert.equal(auth.session().token, "fresh-token");
});

test("native download uses only exact regional API and validated CDN host; other calls use fetch", async t => {
  const oldFetch = global.fetch;
  t.after(() => { global.fetch = oldFetch; });
  const entry = { fileid: 2, parentfolderid: 1, isfolder: false, name: "a.md", size: 3 };
  const calls = [];
  let host = "ptok2.pcloud.com";
  let hosts = [host];
  global.fetch = async href => {
    const url = new URL(href);
    assert.equal(url.hostname, "eapi.pcloud.com");
    if (url.pathname === "/listfolder") return json({ metadata: { folderid: 1, isfolder: true, contents: [entry] } });
    if (url.pathname === "/stat") return json({ metadata: entry });
    throw new Error("Unexpected WebView endpoint");
  };
  const native = async params => {
    calls.push(params);
    if (params.method === "POST") {
      assert.equal(params.url, "https://eapi.pcloud.com/getfilelink");
      assert.equal(params.contentType, "application/x-www-form-urlencoded");
      const body = new URLSearchParams(params.body);
      assert.equal(body.get("access_token"), session.token);
      assert.equal(body.get("fileid"), "2");
      assert.equal(body.get("skipfilename"), "1");
      return { status: 200, json: { result: 0, hosts, path: "/temporary-link" } };
    }
    assert.deepEqual(params, { url: "https://" + host + "/temporary-link", method: "GET", throw: false });
    return { status: 200, arrayBuffer: Uint8Array.of(1, 2, 3).buffer };
  };
  const cloud = new Cloud(session, { id: 1, path: "/" }, undefined, native);
  for (host of ["ptok2.pcloud.com", "def4.pcloud.com", "e42.pcloud.com", "node-8.eu.pcloud.com", "EU-42.PCloud.COM"]) {
    hosts = [host];
    calls.length = 0;
    assert.deepEqual(await cloud.read("a.md", signal()), Uint8Array.of(1, 2, 3));
    assert.deepEqual(calls.map(call => call.method), ["POST", "GET"]);
  }
  const rejected = ["ptok2.pcloud.com.attacker.example", "evil-pcloud.com", "pcloud.com",
    "https://e42.pcloud.com", "e42.pcloud.com:443", "user@e42.pcloud.com", "e42.pcloud.com@evil.example",
    "e42.pcloud.com/path", "e42.pcloud.com?x=1", "e42.pcloud.com#fragment", "e42.pcloud.com\\path",
    "e42.pcloud.com\n", "e42.pcloud.com\r", "e42\n.pcloud.com", "-e42.pcloud.com", "e42-.pcloud.com", "e42..pcloud.com",
    "e_42.pcloud.com", "e42%2epcloud.com", "e42.pcloud.com.", "127.0.0.1", "[::1]",
    "a".repeat(64) + ".pcloud.com", ("a".repeat(63) + ".").repeat(4) + "pcloud.com", null, 42];
  for (const invalid of rejected) {
    hosts = [invalid];
    calls.length = 0;
    await assert.rejects(cloud.read("a.md", signal()), { message: "Unsupported pCloud content host." });
    assert.deepEqual(calls.map(call => call.method), ["POST"]);
  }
  host = "e42.pcloud.com";
  hosts = [...rejected, host];
  calls.length = 0;
  assert.deepEqual(await cloud.read("a.md", signal()), Uint8Array.of(1, 2, 3));
  assert.deepEqual(calls.map(call => call.method), ["POST", "GET"]);
});

test("native download discards cancellation and timeout results without inspecting content", async () => {
  const { postContentLink } = load("api");
  let complete;
  let inspected = false;
  const ignoredResponse = { status: 200, get json() { inspected = true; return { result: 0 }; } };
  const native = () => new Promise(resolve => { complete = resolve; });
  const controller = new AbortController();
  const cancelled = postContentLink("US", native, { access_token: "private" }, controller.signal);
  controller.abort();
  await assert.rejects(cancelled, /cancelled or timed out/);
  complete(ignoredResponse);
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(inspected, false);

  const timedOut = postContentLink("US", native, { access_token: "private" }, signal(), 5);
  await assert.rejects(timedOut, /cancelled or timed out/);
  complete(ignoredResponse);
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(inspected, false);

  await assert.rejects(postContentLink("US", async () => {
    throw new Error("private credential or signed link");
  }, {}, signal()), error => {
    assert.match(error.message, /transport or response failed/);
    assert.ok(!error.message.includes("private"));
    return true;
  });
  await assert.rejects(postContentLink("US", async () => ({
    status: 200, json: { result: 7010, error: "secret provider message" },
  }), {}, signal()), /getfilelink failed \(HTTP 200, pCloud result 7010\)/);
});

test("remote scan reuses only verified exact hash metadata and bypasses cache for reads", async t => {
  const oldFetch = global.fetch;
  t.after(() => { global.fetch = oldFetch; });
  const cache = new Map();
  const cloud = new Cloud(session, { id: 7, path: "/root" }, undefined, undefined, cache);
  let hash = "18446744073709551614";
  let statHash;
  let data = "abc";
  let downloads = 0;
  let exists = true;
  let modified = "Tue, 01 Dec 2026 12:00:00 +0000";
  let fileid = 19;
  const entry = value => JSON.stringify({ name: "note.md", fileid, parentfolderid: 7,
    size: 3, isfolder: false, modified }).replace(/}$/, value === undefined ? "}" : ',"hash":' + value + "}");
  global.fetch = async href => {
    const url = new URL(href);
    if (url.pathname === "/listfolder") return new Response('{"result":0,"metadata":{"folderid":7,"isfolder":true,"contents":[' +
      (exists ? entry(hash) : "") + ']}}');
    if (url.pathname === "/stat") return new Response('{"result":0,"metadata":' + entry(statHash ?? hash) + '}');
    if (url.pathname === "/getfilelink") return json({ hosts: ["c123.pcloud.com"], path: "/file" });
    downloads++;
    return new Response(data);
  };
  const original = await cloud.scan(signal());
  assert.equal(downloads, 1);
  assert.deepEqual(await new Cloud(session, { id: 7, path: "/root" }, undefined, undefined, cache).scan(signal()), original);
  assert.equal(downloads, 1);
  await cloud.read("note.md", signal());
  assert.equal(downloads, 2);
  hash = "18446744073709551615"; // adjacent uint64 values round to the same Number
  data = "xyz";
  assert.notEqual((await cloud.scan(signal())).get("note.md").hash, original.get("note.md").hash);
  assert.equal(downloads, 3);
  statHash = "18446744073709551614";
  fileid++;
  await assert.rejects(cloud.scan(signal()), /changed during download/);
  assert.equal(cache.size, 0);
  statHash = undefined;
  await cloud.scan(signal());
  assert.equal(downloads, 5);
  modified = "invalid";
  await cloud.scan(signal());
  await cloud.scan(signal());
  assert.equal(downloads, 7);
  assert.equal(cache.size, 0);
  modified = "Tue, 01 Dec 2026 12:00:00 +0000";
  for (const invalid of [undefined, '18446744073709551616', '1.5', 'null']) {
    hash = invalid;
    await cloud.scan(signal());
    await cloud.scan(signal());
    assert.equal(cache.size, 0);
  }
  assert.equal(downloads, 15);
  hash = "5";
  await cloud.scan(signal());
  assert.equal(cache.size, 1);
  exists = false;
  assert.equal((await cloud.scan(signal())).size, 0);
  assert.equal(cache.size, 0);
  exists = true;
  await cloud.scan(signal());
  assert.equal(downloads, 17);
});

test("hash parsing consumes complete string tokens, including escaped property names", async t => {
  const oldFetch = global.fetch;
  t.after(() => { global.fetch = oldFetch; });
  const { post } = load("api");
  const name = 'escape "hash":18446744073709551612 and \\test';
  global.fetch = async () => new Response('{"result":0,"metadata":{"name":' + JSON.stringify(name) +
    ',"ha\\u0073h":18446744073709551615}}');
  const { metadata } = await post("US", "stat", {}, signal());
  assert.equal(metadata.name, name);
  assert.equal(metadata.hash, "18446744073709551615");
  global.fetch = async () => new Response('{"result":0,"metadata":{"hash":1,"ha\\u0073h":2}}');
  await assert.rejects(post("US", "stat", {}, signal()), /Ambiguous pCloud metadata/);
});

test("remote scan bounds concurrent downloads and discards aborted batches", async t => {
  const oldFetch = global.fetch;
  t.after(() => { global.fetch = oldFetch; });
  const cache = new Map();
  const cloud = new Cloud(session, { id: 7, path: "/root" }, undefined, undefined, cache);
  const entries = Array.from({ length: 8 }, (_, index) => ({
    name: `note${index}.md`, fileid: index, parentfolderid: 7, isfolder: false, size: 3, hash: index,
    modified: "Tue, 01 Dec 2026 12:00:00 +0000",
  }));
  let active = 0;
  let peak = 0;
  let downloads = 0;
  let controller;
  let fail = false;
  global.fetch = async (href, options) => {
    const url = new URL(href);
    if (url.pathname === "/listfolder") return json({ metadata: { folderid: 7, isfolder: true, contents: entries } });
    if (url.pathname === "/stat") return json({ metadata: entries[Number(options.body.get("fileid"))] });
    if (url.pathname === "/getfilelink") return json({ hosts: ["c123.pcloud.com"], path: "/" + options.body.get("fileid") });
    downloads++;
    active++;
    peak = Math.max(active, peak);
    try {
      await new Promise(resolve => setTimeout(resolve, url.pathname === "/0" ? 15 : 5));
      if (controller) controller.abort();
      if (fail) throw new Error("transport");
      return new Response("abc");
    } finally { active--; }
  };
  assert.equal((await cloud.scan(signal())).size, entries.length);
  assert.equal(downloads, entries.length);
  assert.equal(peak, 6);
  assert.equal(cache.size, entries.length);
  assert.deepEqual([...cache.keys()], entries.map(entry => entry.name));
  await cloud.scan(signal());
  assert.equal(downloads, entries.length);
  for (const entry of entries) entry.hash += 100;
  fail = true;
  await assert.rejects(cloud.scan(signal()), /transport or response failed/);
  assert.equal(active, 0);
  assert.equal(cache.size, 0);
  // Six at once, then three and finally one before giving up.
  assert.equal(downloads, entries.length + 10);
  fail = false;
  controller = new AbortController();
  await assert.rejects(cloud.scan(controller.signal), /cancelled/);
  assert.equal(active, 0);
  assert.equal(cache.size, 0);
  assert.equal(downloads, entries.length + 16);
  controller = undefined;
  await cloud.scan(signal());
  assert.equal(cache.size, entries.length);
});

test("remote scan limits simultaneous buffers and runs oversized files alone", async t => {
  const oldFetch = global.fetch;
  t.after(() => { global.fetch = oldFetch; });
  const cloud = new Cloud(session, { id: 7, path: "/root" });
  const mib = 1024 * 1024;
  const entries = [12, 12, 1, 25, 1].map((size, index) => ({
    name: `file${index}`, fileid: index, parentfolderid: 7, isfolder: false, size: size * mib,
  }));
  let activeBytes = 0;
  let activeCount = 0;
  let peak = 0;
  global.fetch = async (href, options) => {
    const url = new URL(href);
    if (url.pathname === "/listfolder") return json({ metadata: { folderid: 7, isfolder: true, contents: entries } });
    if (url.pathname === "/stat") return json({ metadata: entries[Number(options.body.get("fileid"))] });
    if (url.pathname === "/getfilelink") return json({ hosts: ["c123.pcloud.com"], path: "/" + options.body.get("fileid") });
    const size = entries[Number(url.pathname.slice(1))].size;
    activeBytes += size;
    activeCount++;
    peak = Math.max(peak, activeCount);
    assert.ok(activeBytes <= 24 * mib || activeCount === 1);
    try {
      await new Promise(resolve => setTimeout(resolve, 5));
      return new Response(new Uint8Array(size));
    } finally {
      activeBytes -= size;
      activeCount--;
    }
  };
  assert.equal((await cloud.scan(signal())).size, entries.length);
  assert.equal(peak, 2);
});

test("recursive scan lists selected root once and reuses verified nested versions", async t => {
  const oldFetch = global.fetch;
  t.after(() => { global.fetch = oldFetch; });
  const folder = (folderid, parentfolderid, name, contents) => ({ folderid, parentfolderid, name, isfolder: true, contents });
  const file = (fileid, parentfolderid, name) => ({ fileid, parentfolderid, name, isfolder: false, size: 3, hash: fileid,
    modified: "Tue, 01 Dec 2026 12:00:00 +0000" });
  const note = file(12, 9, "note.md");
  const root = folder(7, 1, "root", [folder(8, 7, "nested", [folder(9, 8, "deeper", [note])]),
    folder(10, 7, "empty", []), folder(11, 7, ".hidden", [file(13, 11, "hidden.md")])]);
  const calls = [];
  global.fetch = async (href, options) => {
    const url = new URL(href);
    if (url.pathname === "/listfolder") {
      const id = Number(options.body.get("folderid"));
      calls.push([id, options.body.get("recursive")]);
      if (options.body.get("recursive") === "1") {
        assert.equal(id, 7);
        return json({ metadata: root });
      }
      const direct = new Map([[7, root], [8, root.contents[0]], [9, root.contents[0].contents[0]]]);
      return json({ metadata: direct.get(id) });
    }
    calls.push(url.pathname);
    if (url.pathname === "/stat") return json({ metadata: note });
    if (url.pathname === "/getfilelink") return json({ hosts: ["c123.pcloud.com"], path: "/content" });
    return new Response("abc");
  };
  const cloud = new Cloud(session, { id: 7, path: "/root" });
  const cold = await cloud.scan(signal());
  assert.deepEqual([...cold.keys()], ["nested/deeper/note.md"]);
  assert.deepEqual(calls, [[7, "1"], "/getfilelink", "/content", "/stat"]);
  calls.length = 0;
  assert.deepEqual(await cloud.scan(signal()), cold);
  assert.deepEqual(calls, [[7, "1"]]);
  calls.length = 0;
  assert.equal((await cloud.folders(signal())).length, 3);
  await cloud.read("nested/deeper/note.md", signal());
  assert.deepEqual(calls, [[7, null], [7, null], [8, null], [9, null], "/getfilelink", "/content", "/stat"]);
});

test("unsupported or incomplete recursive listings restart the entire traversal from the root", async t => {
  const oldFetch = global.fetch;
  t.after(() => { global.fetch = oldFetch; });
  const cache = new Map();
  const cloud = new Cloud(session, { id: 7, path: "/root" }, undefined, undefined, cache);
  const file = { fileid: 19, parentfolderid: 8, name: "note.md", isfolder: false, size: 3, hash: 5,
    modified: "Tue, 01 Dec 2026 12:00:00 +0000" };
  const folder = { folderid: 8, parentfolderid: 7, name: "nested", isfolder: true };
  let mode = "missing";
  let failedFallback = false;
  const calls = [];
  global.fetch = async (href, options) => {
    const url = new URL(href);
    if (url.pathname === "/listfolder") {
      const id = Number(options.body.get("folderid"));
      calls.push([id, options.body.get("recursive")]);
      if (options.body.get("recursive")) {
        if (mode === "unsupported") return json({ result: 1000 });
        if (mode === "transport") throw new Error("connectivity");
        return json({ metadata: { folderid: 7, isfolder: true, contents: [folder,
          { ...file, fileid: 20, parentfolderid: 7, name: "stale.md" }] } });
      }
      if (id === 8 && failedFallback) return json({ result: 2005 });
      return json({ metadata: { folderid: id, isfolder: true, contents: id === 7 ? [folder] : [file] } });
    }
    calls.push(url.pathname);
    if (url.pathname === "/stat") return json({ metadata: file });
    if (url.pathname === "/getfilelink") return json({ hosts: ["c123.pcloud.com"], path: "/content" });
    return new Response("abc");
  };
  for (const attempt of ["missing", "unsupported", "transport"]) {
    mode = attempt;
    calls.length = 0;
    cache.clear();
    assert.deepEqual([...(await cloud.scan(signal())).keys()], ["nested/note.md"]);
    assert.deepEqual(calls, [[7, "1"], [7, null], [8, null], "/getfilelink", "/content", "/stat"]);
  }
  failedFallback = true;
  calls.length = 0;
  await assert.rejects(cloud.scan(signal()), /result 2005/);
  assert.deepEqual(calls, [[7, "1"], [7, null], [8, null]]);
  assert.equal(cache.size, 0);
});

test("malformed recursive trees and cancellation stop before downloads or fallback", async t => {
  const oldFetch = global.fetch;
  t.after(() => { global.fetch = oldFetch; });
  const cloud = new Cloud(session, { id: 7, path: "/root" });
  const file = { fileid: 19, parentfolderid: 7, name: "note.md", isfolder: false, size: 3 };
  const folder = { folderid: 8, parentfolderid: 7, name: "nested", isfolder: true, contents: [] };
  const root = contents => ({ folderid: 7, isfolder: true, contents });
  const cases = [
    [null, /incomplete/],
    [{ ...root([]), folderid: 8 }, /incomplete/],
    [{ folderid: 7, isfolder: true }, /incomplete/],
    [root([file, { ...folder, contents: null }]), /incomplete/],
    [root([file, { ...folder, contents: [{ ...file }] }]), /Invalid pCloud folder listing/],
    [root([file, { ...folder, contents: [{ ...file, parentfolderid: 8 }] }]), /Repeated pCloud file/],
    [root([file, { ...folder, contents: [{ ...folder, folderid: 7, parentfolderid: 8 }] }]), /Repeated pCloud folder/],
    [root([file, { ...file, fileid: 20 }]), /Duplicate/],
    [root([file, { ...file, fileid: 20, name: "NOTE.md" }]), /Conflicting/],
    [root([file, { ...folder, contents: undefined }, { ...file, fileid: 20, parentfolderid: 9 }]), /Invalid pCloud folder listing/],
    [root([file, { ...folder, name: ".hidden", contents: [{ ...file, parentfolderid: 7 }] }]), /Invalid pCloud folder listing/],
  ];
  for (const [metadata, message] of cases) {
    let calls = 0;
    global.fetch = async (href, options) => {
      calls++;
      assert.equal(new URL(href).pathname, "/listfolder");
      assert.equal(options.body.get("recursive"), "1");
      return json({ metadata });
    };
    await assert.rejects(cloud.scan(signal()), message);
    assert.equal(calls, 1);
  }
  let calls = 0;
  global.fetch = async () => { calls++; return new Response('[invalid JSON'); };
  await assert.rejects(cloud.scan(signal()), /Invalid pCloud metadata response/);
  assert.equal(calls, 1);
  const abort = new AbortController();
  global.fetch = async () => { calls++; abort.abort(); return json({ result: 1000 }); };
  await assert.rejects(cloud.scan(abort.signal), /cancelled/);
  assert.equal(calls, 2);
});

test("request timeout is a retryable request failure for recursive listing fallback", async t => {
  const oldFetch = global.fetch;
  t.after(() => { global.fetch = oldFetch; });
  const { post, RequestFailure } = load("api");
  global.fetch = async (_href, options) => new Promise((_, reject) => {
    options.signal.addEventListener("abort", () => reject(new Error("aborted")), { once: true });
  });
  await assert.rejects(post("US", "listfolder", { folderid: "7", recursive: "1" }, signal(), 5), RequestFailure);
});

test("revoked grants and transport errors keep credentials out of error messages", async t => {
  const {post} = load("api");
  const original = global.fetch;
  t.after(() => { global.fetch = original; });
  const calls = [];
  global.fetch = async (url, options) => {
    calls.push({url, options});
    if (calls.length === 1) return json({result: 2000, error: session.token});
    throw new Error("Failed to send " + options.body.toString());
  };
  for (const message of [/pCloud result 2000/, /transport or response failed/]) {
    await assert.rejects(post("EU", "userinfo", {access_token: session.token}, signal()), error => {
      assert.doesNotMatch(error.message, /synthetic-token|access_token/);
      assert.match(error.message, message);
      return true;
    });
  }
  assert.equal(calls.length, 2);
  for (const {url, options} of calls) {
    assert.equal(url, "https://eapi.pcloud.com/userinfo");
    assert.equal(options.method, "POST");
    assert.equal(options.body.get("access_token"), session.token);
    assert.equal(options.redirect, "error");
    assert.equal(options.credentials, "omit");
    assert.equal(options.referrerPolicy, "no-referrer");
    assert.equal(options.cache, "no-store");
  }
});

test("folder creation uses only the current parent, rejects collisions and verifies the returned child", async t => {
  const oldFetch = global.fetch;
  t.after(() => { global.fetch = oldFetch; });
  const cloud = new Cloud(session, { id: 123, path: "/Nested" });
  const child = { isfolder: true, name: "日記", parentfolderid: 123, folderid: 124 };
  let contents = [], metadata = child;
  const calls = [];
  global.fetch = async (href, {body}) => {
    const method = new URL(href).pathname;
    calls.push(method);
    assert.equal(body.get("folderid"), "123");
    if (method === "/listfolder") return json({metadata: {folderid:123, isfolder:true, contents}});
    assert.equal(method, "/createfolder");
    assert.equal(body.get("name"), child.name);
    return json({metadata});
  };
  for (const name of ["", "/", "..", ".hidden", "parent/child", "name ", "x\\y", "CON"]) {
    await assert.rejects(cloud.createFolder(name, signal()));
  }
  await assert.rejects(cloud.createFolder(child.name, AbortSignal.abort()));
  assert.deepEqual(calls, []);
  contents = [child];
  await assert.rejects(cloud.createFolder(child.name, signal()), /already in use/);
  assert.deepEqual(calls, ["/listfolder"]);
  contents = [];
  assert.deepEqual(await cloud.createFolder(child.name, signal()), {id:124, path:"/Nested/日記"});
  assert.deepEqual(calls.slice(1), ["/listfolder", "/createfolder"]);
  for (const bad of [{name:"Other"}, {folderid:123}, {parentfolderid:999}, {isdeleted:true}]) {
    metadata = {...child, ...bad};
    await assert.rejects(cloud.createFolder(child.name, signal()));
  }
});

test("cancelling a scan keeps earlier verified hashes", async t => {
  const entries = [1, 2].map(id => ({ name: id + ".md", fileid: id, parentfolderid: 7, isfolder: false,
    modified: "Tue, 01 Dec 2026 12:00:00 +0000", hash: id, size: 1 }));
  const cache = new Map();
  const cloud = new Cloud(session, { id: 7, path: "/" }, undefined, undefined, cache);
  let downloads = 0, controller;
  t.mock.method(global, "fetch", async (href, { body }) => {
    const url = new URL(href);
    if (url.pathname === "/listfolder") return json({ metadata: { folderid: 7, isfolder: true, contents: entries } });
    if (url.pathname === "/stat") return json({ metadata: entries.find(e => e.fileid === Number(body.get("fileid"))) });
    if (url.pathname === "/getfilelink") return json({ hosts: ["c12.pcloud.com"], path: "/data" });
    downloads++;
    controller?.abort();
    return new Response(Uint8Array.of(1));
  });
  await cloud.scan(signal());
  const verified = new Map(cache);
  entries[0].hash = 9;
  controller = new AbortController();
  await assert.rejects(cloud.scan(controller.signal), /cancelled/);
  assert.deepEqual(cache, verified, "the interrupted download is not cached");
  controller = undefined;
  await cloud.scan(signal());
  assert.equal(downloads, 4, "only the changed file is downloaded again");
});

test("dense scans revalidate the entire tree before caching any download", async t => {
  const entries = Array.from({length:16}, (_, i) => ({
    name: i + ".md", fileid:i + 1, parentfolderid:7, isfolder:false,
    modified:"Tue, 01 Dec 2026 12:00:00 +0000", hash:i, size:1,
  }));
  const cache = new Map();
  const cloud = new Cloud(session, { id:7, path:"/" }, undefined, undefined, cache);
  let lists = 0, calls = 0, change;
  t.mock.method(global, "fetch", async (href, {body}) => {
    calls++;
    const url = new URL(href);
    if (url.pathname === "/listfolder") {
      assert.equal(body.get("recursive"), "1");
      const contents = entries.map(e => ({...e}));
      if (++lists % 2 === 0 && change) change(contents);
      return json({metadata:{folderid:7,isfolder:true,contents:contents.reverse()}});
    }
    if (url.pathname === "/getfilelink") return json({hosts:["c12.pcloud.com"],path:"/data"});
    assert.equal(url.hostname, "c12.pcloud.com");
    return new Response(Uint8Array.of(1));
  });
  for (change of [items => items.pop(), items => { items[0].hash++; },
    items => { items[1].fileid = 20; }, items => { items[2].name = "renamed.md"; }]) {
    await assert.rejects(cloud.scan(signal()), /changed during download/);
    assert.equal(cache.size, 0);
  }
  change = undefined;
  calls = 0;
  assert.equal((await cloud.scan(signal())).size, 16);
  assert.equal(calls, 34);
  const order = [...cache.keys()];
  entries.reverse();
  await cloud.scan(signal());
  assert.equal(calls, 35);
  assert.deepEqual([...cache.keys()], order);
});
