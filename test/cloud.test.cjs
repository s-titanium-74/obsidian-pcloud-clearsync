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
  global.window = { open: href => { browserUrl = new URL(href); } };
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
  const cloud = new Cloud(session, { id: 0, path: "/" });
  const files = new Map();
  let nextId = 10;
  let renames = 0;
  let corrupt = false;
  global.fetch = async (href, options) => {
    const url = new URL(href);
    if (url.hostname === "c42.pcloud.com") {
      const file = files.get(Number(url.pathname.slice(1)));
      return new Response(file.data);
    }
    const body = options.body;
    const fileid = Number(body.get("fileid"));
    const file = files.get(fileid);
    if (url.pathname === "/listfolder") {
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
      const metadata = { fileid: nextId++, parentfolderid: 0, name, isfolder: false, size: data.length };
      files.set(metadata.fileid, { data, metadata });
      return json({ metadata: [metadata] });
    }
    if (url.pathname === "/renamefile") {
      renames++;
      const name = body.get("toname");
      const old = [...files.values()].find(f => f.metadata.name === name);
      if (old) files.delete(old.metadata.fileid);
      file.metadata.name = name;
      return json({ metadata: { ...file.metadata, deletedfileid: old && String(old.metadata.fileid) } });
    }
    if (url.pathname === "/deletefile") {
      files.delete(fileid);
      return json({ metadata: file.metadata });
    }
    throw new Error("unexpected endpoint");
  };
  const first = Uint8Array.of(1, 2, 3);
  const second = Uint8Array.of(4, 5, 6);
  await cloud.write("note.md", first, undefined, signal());
  const expected = (await cloud.scan(signal())).get("note.md");
  await assert.rejects(cloud.write("note.md", second, undefined, signal()), /changed since planning/);
  corrupt = true;
  await assert.rejects(cloud.write("note.md", second, expected, signal()), /verification/);
  assert.equal(renames, 1);
  assert.deepEqual(await cloud.read("note.md", signal()), first);
  corrupt = false;
  await cloud.write("note.md", second, expected, signal());
  assert.equal(renames, 2);
  assert.deepEqual(await cloud.read("note.md", signal()), second);
  await assert.rejects(cloud.remove("note.md", expected, signal()), /changed since planning/);
  const updated = (await cloud.scan(signal())).get("note.md");
  await cloud.remove("note.md", updated, signal());
  assert.equal(await cloud.read("note.md", signal()), null);
});

test("cancelled authorization rejects late regional responses and a fresh attempt uses a new ID", async t => {
  const oldFetch = global.fetch;
  const oldWindow = global.window;
  t.after(() => { global.fetch = oldFetch; global.window = oldWindow; });
  let saved = "";
  const app = { secretStorage: { getSecret: () => saved, setSecret: (_, value) => { saved = value; } } };
  const issuedIds = [];
  global.window = { open: href => { issuedIds.push(new URL(href).searchParams.get("request_id")); } };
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
