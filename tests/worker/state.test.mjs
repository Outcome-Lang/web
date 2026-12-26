// The program's state and the stored one: they do not part.
import test from "node:test";
import assert from "node:assert/strict";
import { deploy, logged, form } from "./harness.mjs";

const full = (q) => /INTO ol_facts/.test(q);

test("a tick whose change cannot be stored did not happen", async () => {
  const app = await deploy("site");
  await app.fetch("/say", form({ t: "first" }));
  const store = app.stores.get("main"), before = store.facts();
  store.fail = full;
  await logged(async () => {
    const r = await app.fetch("/say", form({ t: "lost" }));
    assert.equal(r.status, 500);
    assert.ok(!(await r.text()).includes("SQLITE"));
  });
  store.fail = null;
  assert.deepEqual(store.facts(), before);
  // what follows starts from what is stored: the same after a restart
  await app.fetch("/say", form({ t: "second" }));
  const rows = store.facts().filter((f) => f.includes(":msg "));
  assert.equal(rows.length, 2);
  const live = [...app.objects.get("main").ol.http(Date.now(), "GET", "/", "", "", [], "").dels];
  assert.deepEqual(live, []);
  // the program itself has forgotten it: a rule that needs it does not fire
  app.restart();
  assert.equal((await app.fetch("/say", form({ t: "third" }))).status, 303);
  assert.ok(!store.facts().join().includes("lost"));
});

test("the program's memory goes back too", async () => {
  // ticks counts in the state: a lost tick must not be counted by the next
  const app = await deploy("inst");
  await app.fetch("/i/a/");
  const store = app.stores.get("a");
  store.fail = full;
  await logged(() => app.cron());
  store.fail = null;
  assert.equal(await app.text("/i/a/"), "ticks 0");
  await app.cron();
  assert.equal(await app.text("/i/a/"), "ticks 1");
  app.restart("a");
  assert.equal(await app.text("/i/a/"), "ticks 1");
});

test("a connection whose opening cannot be stored is not opened", async () => {
  const app = await deploy("site");
  const s = await app.socket();
  const store = app.stores.get("main"), object = app.objects.get("main"), before = store.facts();
  assert.equal(before.filter((f) => f.includes(":opened ")).length, 1);
  store.fail = full;
  await logged(async () => {
    assert.equal((await app.socket()).status, 503);
    assert.equal(object.sockets.size, 1, "and is not kept");
    // one that is open stays, though what it says is lost
    s.emit("message", { data: "lost" });
  });
  assert.equal(s.closedWith, null);
  store.fail = null;
  assert.deepEqual(store.facts(), before);
  s.emit("message", { data: "again" });
  assert.deepEqual(store.facts().filter((f) => !before.includes(f)).map((f) => /#\d+:(again|lost)/.exec(f)?.[1]), ["again"]);
});

test("an id is given out once, also one that nothing was stored for", async () => {
  globalThis.fetch = async () => new Response("ok");
  const app = await deploy("net", { PAY_KEY: "sk" });
  await app.fetch("/pay", form({ n: "1" }));
  await app.settle(); // the last id that is stored
  const ids = [];
  const some = async () => { for (let i = 0; i < 5; i++) ids.push(Number(await app.text("/"))); };
  await some();
  await new Promise((r) => setTimeout(r, 20));
  app.restart();
  await some();
  assert.equal(new Set(ids).size, 10, ids.join());
});
