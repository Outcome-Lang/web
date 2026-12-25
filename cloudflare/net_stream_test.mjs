// The Worker's net port and a streamed reply, through its real Durable
// Object class:
//
//   ol build cloudflare examples/egress/stream.ol DEPLOY_DIR
//   node runtime/cloudflare/net_stream_test.mjs DEPLOY_DIR
//
// The object runs on a storage and a fetch that this script provides. The
// service is a body that is only produced as it is read, so the script can
// count how far the object reads ahead of its ticks. It checks that a
// stream's events arrive in order; that the program closes an endless
// stream, after which nothing more is read; that a reply that is not 2xx
// comes back whole, read no further than the bound; and that a stream that
// breaks ends with status 0. The script exits 1 if any check fails.

import { pathToFileURL } from "node:url";
import { resolve } from "node:path";

const dir = process.argv[2];
if (!dir) { console.error("usage: node net_stream_test.mjs DEPLOY_DIR"); process.exit(2); }
const { OLProgram } = await import(pathToFileURL(resolve(dir, "worker.js")).href);

let failed = false;
const check = (what, ok, detail = "") => {
  console.log(`${ok ? "ok  " : "FAIL"} ${what}${ok || !detail ? "" : ": " + detail}`);
  if (!ok) failed = true;
};

// a Durable Object's storage, as far as the object uses it
function storage() {
  const meta = new Map(), facts = new Set();
  const sql = {
    exec(q, ...a) {
      if (q.startsWith("CREATE")) return [];
      if (q.startsWith("SELECT v FROM ol_meta")) return meta.has(a[0]) ? [{ v: meta.get(a[0]) }] : [];
      if (q.startsWith("SELECT f FROM ol_facts")) return [...facts].map((f) => ({ f }));
      if (q.startsWith("INSERT OR IGNORE INTO ol_facts")) { facts.add(a[0]); return []; }
      if (q.startsWith("DELETE FROM ol_facts")) { facts.delete(a[0]); return []; }
      if (q.includes("('schema', ?), ('last_rid', '0')")) { meta.set("schema", a[0]); meta.set("last_rid", "0"); return []; }
      if (q.includes("('schema', ?)")) { meta.set("schema", a[0]); return []; }
      if (q.includes("('last_rid', ?)")) { meta.set("last_rid", a[0]); return []; }
      throw new Error("unexpected SQL: " + q);
    },
  };
  return { sql, transactionSync: (f) => f() };
}

const waiting = [];
const ctx = { storage: storage(), blockConcurrencyWhile: (f) => f(), waitUntil: (p) => waiting.push(p) };
const settle = async () => { while (waiting.length) await waiting.shift(); };
const obj = new OLProgram(ctx, { ANSWER_KEY: "sk-test-123" });

// The service: a body made of the events next() gives (null: the end; an
// Error: the stream breaks), each produced only when it is read.
const enc = new TextEncoder();
const service = { produced: 0, cancelled: 0, aborted: 0, requests: [] };
function body(next) {
  return new ReadableStream({
    pull(controller) {
      const e = next(service.produced);
      if (e === null) return controller.close();
      if (e instanceof Error) return controller.error(e);
      service.produced++;
      controller.enqueue(typeof e === "string" ? enc.encode(e) : e);
    },
    cancel() { service.cancelled++; },
  }, { highWaterMark: 0 });
}
const event = (delta) => `data: ${JSON.stringify({ delta })}\n\n`;
let reply;
globalThis.fetch = async (url, init) => {
  service.requests.push({ url: String(url), headers: init.headers, body: init.body });
  const r = reply(JSON.parse(init.body).topic);
  if (init.signal) init.signal.addEventListener("abort", () => { service.aborted++; });
  return r;
};

const page = async () => (await obj.fetch(new Request("https://ol.test/"))).text();
const tell = async (topic) => {
  service.produced = 0;
  await obj.fetch(new Request("https://ol.test/tell", {
    method: "POST", body: "topic=" + encodeURIComponent(topic), headers: { "Content-Type": "application/x-www-form-urlencoded" },
  }));
  await settle();
};

// a stream that ends, its events split across reads, with what is not an event
const words = "once there was rain and then it was over".split(" ");
const text = ": hello\n\n" + words.map((w, i) => event((i ? " " : "") + w)).join("") + "data: [DONE]\n\n";
reply = () => new Response(body((i) => (i * 5 < text.length ? text.slice(i * 5, i * 5 + 5) : null)), { status: 200 });
await tell("rain");
check("a stream's events arrive in order, then its end", (await page()) === "rain [finished]: once there was rain and then it was over\n", await page());
check("the request is the contract's", service.requests[0].url === "http://localhost:8799/v1/stream"
  && service.requests[0].headers.Authorization === "Bearer sk-test-123");

// one that never ends: the program closes it; nothing is read past the close
reply = () => new Response(body((i) => event(i % 2 ? " on" : " and")), { status: 200 });
await tell("forever");
const line = (await page()).split("\n").find((l) => l.startsWith("forever ")) || "";
const story = line.split("]: ")[1] || "";
check("the program closes an endless stream", line.startsWith("forever [closed: long enough]: ") && story.length >= 190 && story.length <= 200, line);
// each event is 3 or 4 bytes of story: the one that did not fit closed the stream
const events = story.split(" ").length - 1;
check("nothing is read past the event that closed it", service.produced <= events + 2, `${service.produced} events read for ${events} kept`);
check("the service's stream is closed", service.aborted + service.cancelled >= 1);

// the same fields while a stream is open: not made again (a new request has a new id, so ask the object directly)
const before = service.requests.length;
obj.streams.set("tell 7 5:again", { stopped: false, abort: new AbortController() });
await obj.net("tell", "tell 7 5:again");
check("a stream that is open is not opened again", service.requests.length === before);
obj.streams.delete("tell 7 5:again");

// a reply that is not 2xx is not streamed: it comes back whole
reply = () => new Response(body((i) => (i === 0 ? event("not an event: an error") : null)), { status: 429 });
await tell("busy");
check("a reply that is not 2xx ends the request", (await page()).includes("busy [failed]: \n"), await page());

// and is read no further than the bound, however long it is
const mega = new Uint8Array(1 << 16).fill(120);
reply = () => new Response(body((i) => (i < 64 ? mega : null)), { status: 500 });
await tell("huge");
check("a long reply is read no further than 1 MiB", service.produced <= 17, `${service.produced} reads of 64 kB`);
check("and its request still ends", (await page()).includes("huge [failed]: \n"), await page());

// a stream that breaks: what came is kept, and the end says it failed
reply = () => new Response(body((i) => (i === 0 ? event("so far") : new Error("connection reset"))), { status: 200 });
await tell("storm");
check("a stream that breaks ends as failed", (await page()).includes("storm [failed]: so far\n"), await page());

// an event longer than a piece may be is cut (so it is no longer the JSON
// it was: a chunk, and no event), and the stream goes on
reply = () => new Response(body((i) => (i === 0 ? event("y".repeat(1 << 20)) : i === 1 ? event("after") : null)), { status: 200 });
await tell("long");
check("an oversized event is cut and the stream goes on", (await page()).includes("long [finished]: after\n"), await page());

check("no stream is left open", obj.streams.size === 0);
process.exit(failed ? 1 : 0);
