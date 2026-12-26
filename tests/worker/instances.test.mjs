// Instances (/i/NAME/): the index object, the clock, their names, their number.
import test from "node:test";
import assert from "node:assert/strict";
import { deploy, logged, bucket } from "./harness.mjs";

test("the clock ticks every instance, and the index object runs no program", async () => {
  const app = await deploy("inst");
  for (const n of ["a", "b"]) assert.equal(await app.text(`/i/${n}/`), "ticks 0");
  await app.cron();
  await app.cron();
  for (const n of ["a", "b"]) assert.equal(await app.text(`/i/${n}/`), "ticks 2");
  assert.ok(!app.stores.get("__index").tables().includes("ol_facts"), "the index object keeps no program state");
});

test("an instance that fails its clock tick does not stop the others", async () => {
  const app = await deploy("inst");
  for (const n of ["a", "b", "c"]) await app.fetch(`/i/${n}/`);
  app.objects.get("a").fetch = async () => { throw new Error("overloaded"); };
  await logged(() => app.cron());
  for (const n of ["b", "c"]) assert.equal(await app.text(`/i/${n}/`), "ticks 1");
});

test("with more instances than one minute's batch, each gets its turn", async () => {
  const app = await deploy("inst", { OL_CLOCK_BATCH: "2" });
  const names = ["a", "b", "c", "d", "e"];
  for (const n of names) await app.fetch(`/i/${n}/`);
  app.calls.length = 0;
  const lines = await logged(() => app.cron());
  assert.equal(app.calls.filter((c) => c.endsWith("/__ol/clock")).length, 2, "at most a batch a minute");
  assert.ok(lines.some((l) => /5 instances/.test(l)), "and the log says so");
  await logged(async () => { for (let i = 0; i < 4; i++) await app.cron(); });
  for (const n of names) assert.equal(await app.text(`/i/${n}/`), "ticks 2");
});

test("an object knows its name when it boots and at a clock tick", async () => {
  const files = bucket(), removed = [];
  files.delete = async (k) => { removed.push(k); };
  const app = await deploy("inst", { BLOBS: files });
  await app.fetch("/i/case1/");
  await app.fetch("/i/case2/");
  await app.settle();
  assert.deepEqual(removed.splice(0), ["case1/scratch", "case2/scratch"]);
  app.restart("case1");
  await app.cron(); // the clock starts it
  await app.settle();
  assert.deepEqual(removed, ["case1/scratch"]);
});

test("new instances stop at OL_MAX_INSTANCES; a refused one stores nothing, and those that exist go on", async () => {
  const app = await deploy("inst", { OL_MAX_INSTANCES: "2" });
  assert.equal((await app.fetch("/i/a/")).status, 200);
  assert.equal((await app.fetch("/i/b/")).status, 200);
  await logged(async () => assert.equal((await app.fetch("/i/c/")).status, 503));
  assert.deepEqual(app.stores.get("c").tables(), []);
  assert.equal((await app.fetch("/i/a/")).status, 200);
  app.restart("b");
  assert.equal((await app.fetch("/i/b/")).status, 200);
});

test("while the index object fails, instances that exist are served, and new ones asked to wait", async () => {
  const app = await deploy("inst");
  await app.fetch("/i/a/");
  app.stores.get("a").db.exec("DELETE FROM ol_meta WHERE k = 'registered'");
  app.restart("a");
  const index = app.objects.get("__index"), works = index.fetch;
  index.fetch = async () => { throw new Error("overloaded"); };
  await logged(async () => {
    assert.equal((await app.fetch("/i/a/")).status, 200);
    assert.equal((await app.fetch("/i/b/")).status, 503);
  });
  index.fetch = works;
  assert.equal((await app.fetch("/i/b/")).status, 200);
});

test("an instance from before the index knew of any is never refused, and gets the clock", async () => {
  const app = await deploy("inst", { OL_MAX_INSTANCES: "1" });
  await app.fetch("/i/new/");
  // as the first Worker left an object: a state, and no word of the index
  const { storage } = await import("./harness.mjs");
  const old = storage();
  const from = app.stores.get("new").db;
  for (const t of ["ol_meta", "ol_facts"]) {
    old.db.exec(from.prepare("SELECT sql FROM sqlite_master WHERE name = ?").get(t).sql);
    for (const row of from.prepare(`SELECT * FROM ${t}`).all())
      old.db.prepare(`INSERT INTO ${t} VALUES (${Object.keys(row).map(() => "?").join(",")})`).run(...Object.values(row));
  }
  old.db.exec("DELETE FROM ol_meta WHERE k NOT IN ('schema', 'last_rid')");
  app.stores.set("old", old);
  assert.equal(await app.text("/i/old/"), "ticks 0");
  await app.cron();
  assert.equal(await app.text("/i/old/"), "ticks 1");
});

test("the object's own requests cannot be made from outside", async () => {
  const app = await deploy("inst");
  await app.fetch("/i/a/");
  for (const p of ["/i/a/__ol/clock", "/i/a/__ol/register?name=x", "/i/a/__ol/next", "/i/__index/", "/i/__index/__ol/next", "/__ol/next"])
    assert.equal((await app.fetch(p, { method: "POST" })).status, 404, p);
  assert.equal(await app.text("/i/a/"), "ticks 0");
});
