// Runs a built Worker (ol-cloudflare's output) in node: its fetch and cron
// handlers and its Durable Object class, on storage, sockets and files that
// this module provides. tools/test.sh builds the Workers into dist/test/workers
// (OL_WORKERS names another place).
import { DatabaseSync } from "node:sqlite";
import { pathToFileURL } from "node:url";
import { resolve } from "node:path";

// what the Workers runtime allows and node's Request and Response do not
const NodeRequest = globalThis.Request, NodeResponse = globalThis.Response;
globalThis.Request = class extends NodeRequest {
  constructor(u, i) { super(u, i && i.body ? { duplex: "half", ...i } : i); }
};
globalThis.Response = class extends NodeResponse {
  constructor(body, init = {}) {
    if (init.status !== 101) { super(body, init); return; }
    super(null, { status: 200 });
    Object.defineProperty(this, "status", { value: 101 });
    this.webSocket = init.webSocket;
  }
};

class Socket {
  constructor() { this.listeners = {}; this.sent = []; this.closedWith = null; }
  accept() {}
  addEventListener(type, f) { (this.listeners[type] ||= []).push(f); }
  emit(type, e = {}) { for (const f of this.listeners[type] || []) f(e); }
  send(text) { this.sent.push(text); }
  close(code, reason) { this.closedWith ||= [code, reason]; } // (a second close does nothing)
}
// the Response of an upgrade has the client's end; .peer is the object's
globalThis.WebSocketPair = class {
  constructor() { this[0] = new Socket(); this[1] = new Socket(); this[0].peer = this[1]; }
};

// A Durable Object's SQLite storage. fail(query, args), when set, says which
// statements fail, as they do when the storage is full.
export function storage() {
  const db = new DatabaseSync(":memory:");
  const s = {
    db, fail: null,
    sql: {
      exec(q, ...args) {
        if (s.fail && s.fail(q, args)) throw new Error("database or disk is full: SQLITE_FULL");
        const st = db.prepare(q);
        return /^\s*SELECT/i.test(q) ? st.all(...args) : (st.run(...args), []);
      },
    },
    transactionSync(f) {
      db.exec("BEGIN");
      try { const r = f(); db.exec("COMMIT"); return r; } catch (e) { db.exec("ROLLBACK"); throw e; }
    },
    facts: () => db.prepare("SELECT f FROM ol_facts ORDER BY f").all().map((r) => r.f),
    tables: () => db.prepare("SELECT name FROM sqlite_master WHERE type = 'table' ORDER BY name").all().map((r) => r.name),
  };
  return s;
}

// an R2 bucket
export function bucket() {
  const files = new Map();
  return {
    files,
    async put(key, body, options = {}) {
      const bytes = new Uint8Array(await new NodeResponse(body).arrayBuffer());
      files.set(key, { bytes, options });
      return { size: bytes.length };
    },
    async get(key) {
      const f = files.get(key);
      return f ? { body: new NodeResponse(f.bytes).body, size: f.bytes.length, httpEtag: '"e"', httpMetadata: f.options.httpMetadata, customMetadata: f.options.customMetadata } : null;
    },
    async delete(key) { files.delete(key); },
  };
}

const dir = process.env.OL_WORKERS || "dist/test/workers";
export const workerDir = (name) => resolve(dir, name);

// A fresh copy of the Worker's module (its caches are its own).
let copies = 0;
export const load = (name) => import(pathToFileURL(resolve(dir, name, "worker.js")).href + "?copy=" + copies++);

// One deployment: its environment (a variable or binding per key of vars) and
// its objects, made when they are first asked for, as the platform does.
export async function deploy(name, vars = {}) {
  const worker = await load(name);
  const objects = new Map(), stores = new Map(), waiting = [], calls = [];
  const env = { ...vars };
  const make = (n) => {
    if (!stores.has(n)) stores.set(n, storage());
    const o = new worker.OLProgram({ storage: stores.get(n), blockConcurrencyWhile: (f) => f(), waitUntil: (p) => waiting.push(p) }, env);
    objects.set(n, o);
    return o;
  };
  env.OL = {
    idFromName: (n) => n,
    get: (n) => ({
      fetch: async (r, i) => {
        const req = r instanceof NodeRequest ? r : new Request(r, i);
        calls.push(n + " " + req.method + " " + new URL(req.url).pathname);
        return (objects.get(n) || make(n)).fetch(req);
      },
    }),
  };
  return {
    env, objects, stores, calls,
    fetch: (path, init) => worker.default.fetch(new Request(new URL(path, "https://app.test"), init), env),
    text: async (path, init) => (await worker.default.fetch(new Request(new URL(path, "https://app.test"), init), env)).text(),
    socket: async (path = "/ws", headers = {}) => {
      const r = await worker.default.fetch(new Request(new URL(path, "https://app.test"), { headers: { Upgrade: "websocket", ...headers } }), env);
      return r.status === 101 ? r.webSocket.peer : r;
    },
    // everything waitUntil was given, and what that starts
    settle: async () => { while (waiting.length) await waiting.shift(); },
    cron: async () => {
      const mine = [];
      await worker.default.scheduled({}, env, { waitUntil: (p) => mine.push(p) });
      await Promise.all(mine);
    },
    // the platform stops an object and starts it again from its storage
    restart: (n = "main") => { objects.delete(n); },
  };
}

export const form = (fields, headers = {}) => ({
  method: "POST", headers: { "Content-Type": "application/x-www-form-urlencoded", ...headers },
  body: new URLSearchParams(fields).toString(),
});

// What the Worker logged (console.log lines) while f ran; nothing is printed.
export async function logged(f) {
  const log = console.log, lines = [];
  console.log = (...a) => lines.push(a.map(String).join(" "));
  try { await f(lines); } finally { console.log = log; }
  return lines;
}
if (!process.env.OL_SHOW_LOG) console.log = ((log) => (...a) => { if (!String(a[0]).startsWith("ol:")) log(...a); })(console.log);
