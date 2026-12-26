// The Worker's net port: what it sends, where a secret may go, what comes back.
import test from "node:test";
import assert from "node:assert/strict";
import { deploy, logged, form } from "./harness.mjs";

// the network: what was asked of it, and what it answers
let asked = [], answer;
globalThis.fetch = async (url, init) => { asked.push({ url: String(url), ...init }); return answer(url, init); };
const key = { PAY_KEY: "sk-live-1234" };

// The rows of state got after POST /NAME, by name: [status, body]
async function ask(app, name, fields = { n: "1", t: "x" }) {
  asked = [];
  await app.fetch("/" + name, form(fields));
  await app.settle();
  return got(app);
}
const got = (app) => Object.fromEntries(app.objects.get("main").ol && app.stores.get("main").facts().map(row));
// a stored fact got(rid, name, status, body), as Olart writes it: an integer
// is (z N), a string #LENGTH:BYTES
function row(fact) {
  const bytes = Buffer.from(fact, "utf8"), out = [];
  for (let i = 0; i < bytes.length; i++) {
    if (bytes[i] === 35) {
      const colon = bytes.indexOf(58, i), end = colon + 1 + Number(bytes.toString("latin1", i + 1, colon));
      out.push(bytes.toString("utf8", colon + 1, end));
      i = end - 1;
    } else if (bytes[i] === 122) {
      const end = bytes.indexOf(41, i);
      out.push(Number(bytes.toString("latin1", i + 2, end)));
      i = end;
    }
  }
  const [, , name, status, body] = out;
  return [name, [status, body]];
}

test("an integer is a JSON number, exact at any size, as from ol run", async () => {
  answer = () => new Response("ok");
  const app = await deploy("net", key), big = "12345678901234567890";
  await ask(app, "pay", { n: big });
  assert.match(asked[0].body, new RegExp(`^\\{"id":\\d+,"amount":${big},"acct":9007199254740993\\}$`));
  await ask(app, "say", { n: big, t: 'a "quote"' });
  assert.equal(asked[0].body, `{"n":${big},"words":["a \\"quote\\""]}`);
  await ask(app, "look", { n: big, t: "a&b" });
  assert.match(asked[0].url, new RegExp(`^https://look\\.example/\\?v=1&id=\\d+&amount=${big}&words=a%26b$`));
});

test("a long reply reaches the program, and the JSON in it", async () => {
  const app = await deploy("net", key);
  for (const size of [8_000, 10_000, 60_000, 1_000_000]) {
    const text = "né".repeat(size / 3);
    answer = () => new Response(JSON.stringify({ text }));
    const g = await ask(app, "say");
    assert.equal(g.say[0], 200, `${size} bytes`);
    assert.equal(g["say data"][1], text, `${size} bytes`);
    app.stores.get("main").db.exec("DELETE FROM ol_facts");
    app.restart();
  }
});

test("a long reply is cut at 1 MiB, between characters", async () => {
  const app = await deploy("net", key);
  answer = () => new Response("x" + "é".repeat(600_000));
  const [status, body] = (await ask(app, "pay")).pay;
  assert.equal(status, 200);
  assert.equal(body, "x" + "é".repeat((2 ** 20 - 2) / 2));
});

test("a client's long message reaches the program", async () => {
  const app = await deploy("net", key);
  const s = await app.socket();
  for (const text of ["w".repeat(100_000), "two words ".repeat(20_000)]) {
    s.emit("message", { data: text });
    assert.equal(s.closedWith, null);
    assert.equal(got(app).ws[1], text);
    app.stores.get("main").db.exec("DELETE FROM ol_facts");
  }
  s.emit("message", { data: "w".repeat(2 ** 20 + 1) });
  assert.equal(s.closedWith[0], 1009);
});

test("a service that does not answer is given up at the deadline", async () => {
  const app = await deploy("net", { ...key, OL_NET_DEADLINE: "1" });
  answer = () => new Promise(() => {}); // heeds no signal
  const t = Date.now();
  assert.deepEqual((await ask(app, "pay")).pay, [0, "no whole reply within 1 s"]);
  // nor one that trickles, however alive it seems
  let closed = false;
  answer = () => new Response(new ReadableStream({ async pull(c) { await new Promise((r) => setTimeout(r, 100)); if (!closed) c.enqueue(Buffer.from(".")); }, cancel() { closed = true; } }));
  assert.deepEqual((await ask(app, "look")).look, [0, "no whole reply within 1 s"]);
  assert.ok(closed, "and it is read no further");
  assert.ok(Date.now() - t < 5000);
  assert.ok(asked.every((a) => a.signal.aborted), "and the connection is closed");
});

test("a stream has the deadline until it begins, and then goes on", async () => {
  const app = await deploy("net", { ...key, OL_NET_DEADLINE: "1" });
  answer = () => new Promise(() => {});
  assert.deepEqual((await ask(app, "feed")).feed, [0, "no whole reply within 1 s"]);
  let n = 0;
  answer = () => new Response(new ReadableStream({ async pull(c) { await new Promise((r) => setTimeout(r, 400)); if (n++ < 4) c.enqueue(Buffer.from(n === 4 ? "last\n" : ".")); else c.close(); } }));
  const g = await ask(app, "feed");
  assert.equal(g.piece[1], "...last");
});

test("a secret crosses the network over https only, unless the operator names the host", async () => {
  answer = () => new Response("ok");
  let app = await deploy("net", key);
  let g = await ask(app, "plain");
  assert.equal(asked.length, 0);
  assert.equal(g.plain[0], 0);
  assert.match(g.plain[1], /PAY_KEY goes over https/);
  assert.ok(!g.plain[1].includes(key.PAY_KEY));
  for (const [hosts, ok] of [["other.example, Plain.example:8080", true], ["1", true], ["plain.example", false], ["plain.example:80", false], ["", false]]) {
    app = await deploy("net", { ...key, OL_NET_ALLOW_HTTP_SECRETS: hosts });
    await ask(app, "plain");
    assert.equal(asked.length, ok ? 1 : 0, JSON.stringify(hosts));
  }
  for (const host of ["localhost:9000", "127.0.0.1", "[::1]:9000"]) {
    app = await deploy("net", key);
    await app.fetch("/");
    app.objects.get("main").nets.plain.url = `http://${host}/run`;
    await ask(app, "plain");
    assert.equal(asked.length, 1, host);
  }
});

test("a secret goes to a binding (NAME.internal), which no network is between", async () => {
  const calls = [];
  const PROCESSOR = { idFromName: (n) => n, get: (n) => ({ fetch: async (url, init) => { calls.push([n, url, init.headers["X-Key"]]); return new Response("done"); } }) };
  let app = await deploy("net", { ...key, PROCESSOR });
  assert.deepEqual((await ask(app, "inner")).inner, [200, "done"]);
  assert.deepEqual(calls, [["main", "http://processor.internal/run", key.PAY_KEY]]);
  assert.equal(asked.length, 0);
  // without the binding there is nowhere to send it
  app = await deploy("net", { ...key, OL_NET_ALLOW_HTTP_SECRETS: "1" });
  assert.equal((await ask(app, "inner")).inner[0], 0);
  assert.equal(asked.length, 0);
});

test("a contract does not set the headers that frame or route a request", async () => {
  answer = () => new Response("ok");
  for (const h of ["Host", "content-length", "Transfer_Encoding", "Proxy-Authorization", "X-Forwarded-For"]) {
    const app = await deploy("net", key);
    await app.fetch("/");
    app.objects.get("main").nets.pay.headers = [[h, [["text", "x"]]]];
    assert.match((await ask(app, "pay")).pay[1], /does not set the header/, h);
    assert.equal(asked.length, 0, h);
  }
});

test("a secret that comes back is masked, also one stored with a line end", async () => {
  for (const PAY_KEY of ["sk-live-1234", "sk-live-1234\n", " sk-live-1234\r\n"]) {
    const app = await deploy("net", { PAY_KEY });
    answer = (_, init) => new Response("you said: " + init.headers.Authorization + "; bye");
    assert.deepEqual((await ask(app, "pay")).pay, [200, "you said: Bearer " + "*".repeat(12) + "; bye"], JSON.stringify(PAY_KEY));
    assert.equal(asked[0].headers.Authorization, "Bearer sk-live-1234");
    answer = () => { throw new Error("cannot reach https://pay.example with sk-live-1234"); };
    app.stores.get("main").db.exec("DELETE FROM ol_facts");
    app.restart();
    assert.deepEqual((await ask(app, "pay")).pay, [0, "cannot reach https://pay.example with " + "*".repeat(12)]);
  }
});

test("overlapping copies of a secret, and one the cut falls in, are masked", async () => {
  const app = await deploy("net", { PAY_KEY: "abab" });
  answer = () => new Response("x".repeat(2 ** 20 - 6) + "ababab" + "ab");
  const [, body] = (await ask(app, "pay")).pay;
  assert.equal(body.length, 2 ** 20);
  assert.equal(body.slice(-7), "x******");
});

test("a secret no header can carry is refused, without being quoted", async () => {
  answer = () => new Response("ok");
  const app = await deploy("net", { PAY_KEY: "sk-\nlive" });
  const [status, body] = (await ask(app, "pay")).pay;
  assert.equal(status, 0);
  assert.match(body, /PAY_KEY has a character no header can carry/);
  assert.ok(!body.includes("live"));
  assert.equal(asked.length, 0);
});
