// Uploads (the blobs port), and replies kept for the next visitor (--cache-gets).
import test from "node:test";
import assert from "node:assert/strict";
import { bucket, deploy, logged } from "./harness.mjs";

const MiB = 1 << 20;
// a body without a Content-Length, that counts what is read of it
function endless(total) {
  const s = { read: 0 };
  s.body = new ReadableStream({ pull(c) { if (s.read >= total) return c.close(); s.read += 1 << 16; c.enqueue(new Uint8Array(1 << 16)); } }, { highWaterMark: 0 });
  return s;
}
const files = (list) => {
  const f = new FormData();
  for (const [name, size, type] of list) f.append("f", new File([new Uint8Array(size)], name, { type }));
  return { method: "POST", body: f };
};

test("a file is stored, and the program told of it", async () => {
  const BLOBS = bucket(), app = await deploy("files", { BLOBS });
  const r = await (await app.fetch("/__blob?name=a.txt", { method: "PUT", body: "hello", headers: { "Content-Type": "text/plain" } })).json();
  assert.deepEqual([r.name, r.bytes], ["a.txt", 5]);
  const got = await app.fetch("/file/" + r.id);
  assert.equal(got.status, 200);
  assert.equal(await got.text(), "hello");
  assert.equal((await app.fetch("/file/" + r.id, { method: "GET" })).headers.get("Content-Security-Policy"), "sandbox; default-src 'none'");
  assert.equal((await app.fetch("/__blob", files([["b.bin", 10], ["c.bin", 20]]))).status, 303);
  assert.equal(BLOBS.files.size, 3);
});

test("an upload is read no further than the bound, whatever length it does not say", async () => {
  const BLOBS = bucket(), app = await deploy("files", { BLOBS });
  for (const type of ["application/octet-stream", "multipart/form-data; boundary=x"]) {
    const s = endless(64 * MiB);
    assert.equal((await app.fetch("/__blob?name=big", { method: "PUT", body: s.body, headers: { "Content-Type": type } })).status, 413, type);
    assert.ok(s.read <= 17 * MiB, `${s.read} bytes read (${type})`);
  }
  assert.equal(BLOBS.files.size, 0);
});

test("a form's files are all looked at before any is stored", async () => {
  const BLOBS = bucket(), app = await deploy("files", { BLOBS });
  assert.equal((await app.fetch("/__blob", files([["a", 9 * MiB], ["b", 9 * MiB]]))).status, 413);
  assert.equal((await app.fetch("/__blob", files(Array.from({ length: 17 }, (_, i) => ["f" + i, 1])))).status, 413);
  assert.equal((await app.fetch("/__blob", files([["a", 1], ["n".repeat(256), 1]]))).status, 400);
  assert.equal((await app.fetch("/__blob?name=" + "n".repeat(12_000), { method: "PUT", body: "x" })).status, 400);
  assert.equal((await app.fetch("/__blob", { method: "POST", body: "no form", headers: { "Content-Type": "multipart/form-data; boundary=x" } })).status, 400);
  assert.equal(BLOBS.files.size, 0);
});

test("a file the program refuses is not kept, and the reply does not say why", async () => {
  const BLOBS = bucket(), app = await deploy("files", { BLOBS });
  const lines = await logged(async () => {
    const r = await app.fetch("/__blob?name=refuse", { method: "PUT", body: "x" });
    assert.equal(r.status, 500);
    assert.match(await r.text(), /^the program did not accept the file \(request \d+ in the server's log\)\n$/);
  });
  assert.ok(lines.some((l) => l.includes("blob_stored")), lines.join("\n"));
  // nor one whose tick breaks off
  const object = app.objects.get("main");
  object.ol = { ...object.ol, extern() { throw new Error("out of memory"); } };
  await logged(async () => assert.equal((await app.fetch("/__blob?name=ok", { method: "PUT", body: "x" })).status, 500));
  assert.equal(BLOBS.files.size, 0);
});

test("a kept reply is only for who asks with the same headers the program reads", async () => {
  const app = await deploy("files");
  const get = (headers) => app.fetch("/key", { headers });
  const mine = await get({ "X-Api-Key": "k1" });
  assert.equal(await mine.text(), "for the key's owner");
  assert.equal((await get({})).status, 401);
  assert.equal((await get({ "X-Api-Key": "k2" })).status, 401);
  assert.equal((await get({ "X-Api-Key": "k1" })).status, 200, "nor is a refusal kept for the owner");
  // the tag of one is not that of the other
  assert.equal((await get({ "If-None-Match": mine.headers.get("ETag") })).status, 401);
  assert.equal((await get({ "X-Api-Key": "k1", "If-None-Match": mine.headers.get("ETag") })).status, 304);
  assert.match(mine.headers.get("Cache-Control"), /private/);
});

test("what is made of a random value or of the time is not kept", async () => {
  const app = await deploy("files");
  assert.notEqual(await app.text("/token"), await app.text("/token"));
  await app.text("/time");
  assert.equal(app.objects.get("main").replies.size, 0);
});

test("what depends on the state alone is kept, until it changes", async () => {
  const app = await deploy("files");
  assert.equal(await app.text("/count"), "count 0");
  const object = app.objects.get("main"), http = object.ol.http;
  let ticks = 0;
  object.ol = { ...object.ol, http: (...a) => { ticks++; return http(...a); } };
  assert.equal(await app.text("/count"), "count 0");
  assert.equal(ticks, 0);
  await app.fetch("/count", { method: "POST" });
  assert.equal(await app.text("/count"), "count 1");
});

test("kept replies are bounded in bytes", async () => {
  const app = await deploy("files");
  for (let i = 0; i < 6; i++) assert.equal((await app.text("/big?" + i)).length, 3_000_000);
  const kept = [...app.objects.get("main").replies.values()].reduce((n, r) => n + r.body.length, 0);
  assert.ok(kept > 0 && kept <= 8 * MiB, String(kept));
});
