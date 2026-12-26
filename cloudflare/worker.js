// OL on Cloudflare: a Worker and Durable Objects serve a program that
// `ol-cloudflare` compiled and proved.
//
// - A Durable Object (OLProgram) is the server: it holds the program's
//   state (its SQLite storage, one row per fact), runs every tick on
//   olserve.js (the verified core, as ol run runs it), keeps the WebSocket
//   connections, and sends each tick's messages and shared-state changes.
//   A Durable Object handles one event at a time, so ticks are serial, as in
//   ol run; each tick's state change is stored before anything is sent.
//   With `--instances`, there is one object per instance: /i/NAME/... goes
//   to the object NAME, which sees the path after the prefix and the header
//   x-ol-instance: NAME. Without it, one object ("main") serves everything.
//   Anyone who may reach the app makes an instance by asking for a new name:
//   there are at most OL_MAX_INSTANCES (a variable; 10000 if unset).
// - The Worker serves the static files (ol.js, ol-dom.js, the compiled
//   client, widgets) itself, with ETags, and passes everything else to the
//   object. It also checks Cloudflare Access (when ACCESS_TEAM_DOMAIN and
//   ACCESS_AUD are set), before it serves anything: the signed-in user's
//   email reaches the program as the header x-ol-user, which no client can
//   set itself. The assertion does not: it signs in whoever has it.
// - A request that a page of another site sent is refused, but for GET, HEAD
//   and OPTIONS (OL_ALLOW_CROSS_ORIGIN_POST = 1, a variable, lets them in);
//   so is one with more than OL_MAX_FIELDS form fields, headers or cookies
//   (2000 if unset). Why a request failed is in the log, under the number
//   its reply names; with OL_SHOW_ERRORS = 1 the reply says it too (for
//   wrangler dev: it names the program's facts). All as in ol run.
// - A cron trigger (every minute) delivers clock ticks, for programs that
//   declare clock(rid): a deadline is met within a minute, not a second.
//   With instances, an index object remembers which exist (each tells it
//   once, before it first starts), and the cron reaches OL_CLOCK_BATCH of
//   them (a variable; 400 if unset) each minute, in turn.
// - [to net] requests are made with fetch(), from the contract alone;
//   secrets are the Worker's secrets (wrangler secret put NAME), sent over
//   https only, or to a binding (NAME.internal), or to a host that
//   OL_NET_ALLOW_HTTP_SECRETS names (a variable, as for ol run). A request
//   has OL_NET_DEADLINE seconds (a variable; 60) for its whole reply. A
//   streamed reply (reply stream sse / lines) is read one piece at a time:
//   each piece's tick runs before the next piece is read.
// - The platform's ports: "%blobs" keeps files in R2 (the BLOBS binding),
//   outside the state: PUT /__blob?name=... stores a body under a fresh id
//   and the program learns of it as blob_stored(rid, id, user, name, ctype,
//   bytes, sha256); a request's tick that emits blob_send(rid, id) is
//   answered with that file as the body; blob_delete(rid, id) removes one.
//   "%access" tells a program who opened a WebSocket: ws_user(rid, conn,
//   user), right after ws_open.
//
// Written by `ol-cloudflare`; the files it imports are written next to
// it. See docs/language.md, "Hosting on Cloudflare".

import { createHash, pbkdf2Sync } from "node:crypto";
import { Buffer } from "node:buffer";
import * as olserve from "./olserve.js";
import { server as SERVER, files, config } from "./ol-files.js";

// password_hash's PBKDF2 at native speed (olserve.ml, use_host_crypto)
globalThis.OL_HOST_CRYPTO = {
  pbkdf2: (pw, salt, count) =>
    pbkdf2Sync(Buffer.from(pw, "latin1"), Buffer.from(salt, "latin1"), count, 32, "sha256").toString("hex"),
};
const OLServer = olserve.OLServer || olserve.default?.OLServer || globalThis.OLServer;

const INDEX = "__index";
const instanceOf = (env, name) => env.OL.get(env.OL.idFromName(name));
// a variable of the deployment that is a whole number, or what it is when unset
const intVar = (v, unset) => (/^[0-9]{1,9}$/.test(String(v ?? "")) && Number(v) > 0 ? Number(v) : unset);

// ---------- the Worker: static files, Access, routing to an object ----------

export default {
  async fetch(request, env) {
    let r;
    try {
      r = await answer(request, env);
    } catch (e) {
      // the program could not be started, or its object was stopped
      console.log(`ol: ${request.method} ${new URL(request.url).pathname} failed: ${oneLine(e && e.message || e)}`);
      r = new Response("the request failed\n", { status: 500 });
    }
    if (r.webSocket) return r;
    // a reply is what its type says, never what a browser guesses from it
    r = new Response(r.body, r);
    r.headers.set("X-Content-Type-Options", "nosniff");
    return r;
  },
  async scheduled(event, env, ctx) {
    if (!config.instances) {
      ctx.waitUntil(instanceOf(env, "main").fetch("https://ol.internal/__ol/clock", { method: "POST" }));
      return;
    }
    // some of the instances each minute, in turn, since an invocation may only
    // make so many requests; a few at a time; and one that fails does not
    // stop the others
    ctx.waitUntil((async () => {
      const batch = intVar(env.OL_CLOCK_BATCH, 400);
      const { names, total } = await (await instanceOf(env, INDEX).fetch("https://ol.internal/__ol/next?limit=" + batch, { method: "POST" })).json();
      if (total > names.length) console.log(`ol: ${total} instances; the clock reaches ${names.length} of them each minute, in turn`);
      let at = 0, failed = 0;
      const some = async () => {
        while (at < names.length) {
          const n = names[at++];
          try {
            const r = await instanceOf(env, n).fetch("https://ol.internal/__ol/clock", { method: "POST", headers: { "x-ol-instance": n } });
            if (!r.ok) failed++;
          } catch (e) {
            failed++;
          }
        }
      };
      await Promise.all(Array.from({ length: 16 }, some));
      if (failed) console.log(`ol: the clock did not reach ${failed} instance(s)`);
    })());
  },
};

async function answer(request, env) {
  const url = new URL(request.url);
  // the instance, from the path (/i/NAME/...) or the one object
  let name = "main", path = url.pathname;
  if (config.instances) {
    const m = /^\/i\/([A-Za-z0-9_.-]{1,64})(\/.*)?$/.exec(url.pathname);
    if (!m) return new Response("not found (instances live at /i/NAME/)\n", { status: 404 });
    name = m[1];
    path = m[2] || "/";
    if (name === INDEX) return new Response("not found\n", { status: 404 });
  }
  if (path.startsWith("/__ol/")) return new Response("not found\n", { status: 404 });
  // who is asking: Cloudflare Access's assertion, checked here, before
  // anything is served; the program sees the email as x-ol-user and nothing else
  const who = await accessUser(request, env);
  if (who === null) return new Response("forbidden (no valid Cloudflare Access assertion)\n", { status: 403 });
  if (!ownSite(request, url) && env.OL_ALLOW_CROSS_ORIGIN_POST !== "1") {
    console.log(`ol: ${request.method} ${path} refused: sent by a page of another site (OL_ALLOW_CROSS_ORIGIN_POST = 1 lets such requests in)`);
    return new Response("a page of another site cannot send this request\n", { status: 403 });
  }
  const f = files[path];
  const isWs = (request.headers.get("Upgrade") || "").toLowerCase() === "websocket";
  if (f && request.method === "GET" && !isWs) {
    const [ctype, body, etag] = f;
    const headers = { "Content-Type": ctype, ETag: etag, "Cache-Control": (who.until ? "private" : "public") + ", max-age=60, must-revalidate" };
    if (request.headers.get("If-None-Match") === etag) return new Response(null, { status: 304, headers });
    return new Response(body, { headers });
  }
  const headers = new Headers(request.headers);
  for (const h of ["x-ol-user", "x-ol-instance", "x-ol-until"]) headers.delete(h);
  withoutAccess(headers);
  if (who.user) headers.set("x-ol-user", who.user);
  if (who.until) headers.set("x-ol-until", String(who.until)); // for the object: when a connection ends
  if (config.instances) headers.set("x-ol-instance", name);
  const target = new URL(request.url);
  target.pathname = path;
  const req = new Request(target.toString(), { method: request.method, headers, body: request.body, redirect: "manual" });
  return instanceOf(env, name).fetch(req);
}

const oneLine = (text) => String(text).trim().replace(/\s*\n\s*/g, " | ").slice(0, 4000);

// Whether a page of this site sent the request, or no page did: a browser
// says in Sec-Fetch-Site which site's page sent it, or else in Origin.
function sameOrigin(request, url) {
  const origin = request.headers.get("Origin");
  if (!origin) return true; // non-browser client
  return origin.toLowerCase() === url.origin.toLowerCase();
}
function ownSite(request, url) {
  if (["GET", "HEAD", "OPTIONS"].includes(request.method)) return true;
  const site = request.headers.get("Sec-Fetch-Site");
  return site === null ? sameOrigin(request, url) : ["same-origin", "none"].includes(site.trim().toLowerCase());
}

// ---------- Cloudflare Access: the user's email, from the signed assertion ----------

// the team's keys, since when, and when asking for them last failed
let jwks = { at: 0, keys: new Map(), failed: 0 };
const KEYS_FRESH = 3600_000; // asked for again after an hour,
const KEYS_UNKNOWN = 30_000; // or for a key that is not among them (anyone can send a token that names one)
const KEYS_RETRY = 5_000; // but not at once after a failure,
const KEYS_LAST = 24 * 3600_000; // for which the known ones go on, a day at most

// Without the credentials of Cloudflare Access: whoever has one is signed in.
function withoutAccess(headers) {
  for (const h of [...headers.keys()]) if (h.startsWith("cf-access-")) headers.delete(h);
  const cookies = headers.get("Cookie");
  if (cookies === null) return;
  const rest = cookies.split(";").filter((c) => !/^\s*CF_(Authorization|AppSession|Binding)/i.test(c)).join(";").trim();
  if (rest) headers.set("Cookie", rest);
  else headers.delete("Cookie");
}

// { user, until }: the email, and when the assertion expires (in seconds; 0
// without Access). null: there is no valid one.
async function accessUser(request, env) {
  const team = env.ACCESS_TEAM_DOMAIN, aud = env.ACCESS_AUD;
  // Fail closed if Access is only partially configured (prevents misconfiguration bypass).
  if ((team && !aud) || (!team && aud)) return null;
  // Access not configured (wrangler dev): anonymous, or OL_DEV_USER (a var for
  // local development only: never set it on a deployed Worker)
  if (!team && !aud) return { user: env.OL_DEV_USER || "", until: 0 };
  const token = request.headers.get("Cf-Access-Jwt-Assertion") || cookie(request, "CF_Authorization");
  if (!token) return null;
  try {
    const [h, p, s] = token.split(".");
    const header = JSON.parse(b64url(h)), payload = JSON.parse(b64url(p));
    if (header.alg !== "RS256") return null;
    const now = Math.floor(Date.now() / 1000);
    const auds = Array.isArray(payload.aud) ? payload.aud : [payload.aud];
    if (!auds.includes(aud) || payload.iss !== `https://${team}` || !(payload.exp > now) || (payload.nbf && payload.nbf > now + 60)) return null;
    const key = await accessKey(team, header.kid);
    if (!key) return null;
    const ok = await crypto.subtle.verify({ name: "RSASSA-PKCS1-v1_5" }, key, b64urlBytes(s), new TextEncoder().encode(h + "." + p));
    if (!ok) return null;
    const email = payload.email || payload.common_name || payload.sub;
    return typeof email === "string" && email !== "" ? { user: email, until: payload.exp } : null;
  } catch (e) {
    return null;
  }
}

async function accessKey(team, kid) {
  const now = Date.now();
  if (now - jwks.at > (jwks.keys.has(kid) ? KEYS_FRESH : KEYS_UNKNOWN) && now - jwks.failed > KEYS_RETRY) {
    try {
      const r = await fetch(`https://${team}/cdn-cgi/access/certs`);
      if (!r.ok) throw new Error("status " + r.status);
      const m = new Map();
      for (const k of (await r.json()).keys) {
        try {
          m.set(k.kid, await crypto.subtle.importKey("jwk", k, { name: "RSASSA-PKCS1-v1_5", hash: "SHA-256" }, false, ["verify"]));
        } catch (e) { /* a key of another kind: the others still count */ }
      }
      jwks = { at: now, keys: m, failed: 0 };
    } catch (e) {
      jwks.failed = now;
      console.log(`ol: the keys of ${team} could not be had: ${String(e && e.message || e)}`);
    }
  }
  return (now - jwks.at < KEYS_LAST && jwks.keys.get(kid)) || null;
}

const b64urlBytes = (s) => Uint8Array.from(atob(s.replace(/-/g, "+").replace(/_/g, "/")), (c) => c.charCodeAt(0));
const b64url = (s) => new TextDecoder().decode(b64urlBytes(s));
function cookie(request, name) {
  const c = request.headers.get("Cookie") || "";
  for (const part of c.split(";")) {
    const [k, ...v] = part.trim().split("=");
    if (k === name) return v.join("=");
  }
  return "";
}

// ---------- the wire format (Protocol.v), for port messages ----------

const utf8 = new TextEncoder();
const fromUtf8 = new TextDecoder();

function decodeMessage(text) {
  const data = utf8.encode(text);
  let i = data.indexOf(32);
  if (i < 0) return [text, []];
  const name = fromUtf8.decode(data.subarray(0, i));
  const fields = [];
  i += 1;
  while (i < data.length) {
    if ((data[i] === 116 || data[i] === 102) && (i + 1 === data.length || data[i + 1] === 32)) {
      fields.push(data[i] === 116);
      i += 2;
      continue;
    }
    let k = i;
    if (data[k] === 45) k++;
    while (k < data.length && data[k] >= 48 && data[k] <= 57) k++;
    const num = fromUtf8.decode(data.subarray(i, k));
    if (data[k] === 58) {
      const n = parseInt(num, 10);
      fields.push(fromUtf8.decode(data.subarray(k + 1, k + 1 + n)));
      i = k + 1 + n + 1;
    } else {
      fields.push(BigInt(num));
      i = k + 1;
    }
  }
  return [name, fields];
}

function encodeField(v) {
  if (typeof v === "boolean") return v ? "t" : "f";
  if (typeof v === "bigint" || typeof v === "number") return String(v);
  return utf8.encode(v).length + ":" + v;
}

const encodeMessage = (name, fields) => [name, ...fields.map(encodeField)].join(" ");

// ---------- the program ----------

const MAX_BODY = 1 << 20; // a reply from the network, and a request's body
const MAX_BLOB_BYTES = 16 << 20; // 16 MiB cap per uploaded blob
const MAX_BLOB_FILES = 16; // max files per multipart upload
const MAX_BLOB_NAME = 255; // characters of a file's name
const MAX_CACHE_ENTRIES = 256; // cached GET replies: at most so many,
const MAX_CACHE_BYTES = 8 << 20; // and so many bytes (characters) of them together
const MAX_WS_MSG_BYTES = 1 << 20; // a client's message, as ol run's
// (these are runtime/ports/olnet.py's)
const NET_DEADLINE = 60; // seconds for a request and its whole reply; for a stream, until its reply begins
const MAX_STREAMS = 64; // streamed replies open at once
const STREAM_IDLE = 60000; // a stream that sends nothing for this long (ms) is closed,
const PIECE_WAIT = 300000; // and one that sends no whole piece for this long
const STREAM_PIECE = MAX_BODY; // the longest piece of a streamed reply; a longer one is cut

// ---------- what a [to net] request may say, and where its secrets may go ----------
// (runtime/ports/olnet.py has the same rules, for ol run)

// headers that frame or route a request are the platform's; some servers read
// a _ in a name as a -
const RESERVED = new Set(["host", "content-length", "transfer-encoding", "connection", "keep-alive", "upgrade", "te",
  "trailer", "expect", "forwarded", "x-forwarded-for", "x-forwarded-host", "x-forwarded-proto", "x-real-ip"]);
function reservedHeader(name) {
  const n = name.toLowerCase().replace(/_/g, "-");
  return RESERVED.has(n) || n.startsWith("proxy-");
}
const sendable = (text) => /^[\x20-\x7e\x80-\xff]*$/.test(text);

// http:// is for this machine (wrangler dev), and for the hosts the operator
// names, with their ports as in the contract's URL; 1 is any
function secretsMayGoTo(url, env) {
  if (url.protocol === "https:" || ["localhost", "127.0.0.1", "[::1]"].includes(url.hostname)) return true;
  const allowed = String(env.OL_NET_ALLOW_HTTP_SECRETS ?? "");
  return allowed === "1" || allowed.split(",").some((h) => h.trim().toLowerCase() === url.host);
}

// a value as JSON; an integer is a number, exact at any size
const jsonValue = (v) => (typeof v === "bigint" ? v.toString() : JSON.stringify(v));

// ---------- replies from the network, read with a bound ----------

// At most max bytes of a reply's body; the rest is not read, nor is any more
// of it once ended (a promise that fails) does.
async function readCapped(res, max, ended) {
  if (!res.body) return new Uint8Array(0);
  const reader = res.body.getReader();
  const parts = [];
  let n = 0;
  try {
    while (n < max) {
      const { done, value } = await (ended ? Promise.race([reader.read(), ended]) : reader.read());
      if (done) break;
      parts.push(value.subarray(0, max - n));
      n += Math.min(value.length, max - n);
    }
  } finally {
    reader.cancel().catch(() => {});
  }
  const all = new Uint8Array(n);
  let at = 0;
  for (const part of parts) { all.set(part, at); at += part.length; }
  return all;
}

// bytes, with every copy of a secret in them covered by stars, as many: what
// is cut off afterwards still holds no part of a masked copy. Copies are
// looked for before any is covered, since two may overlap.
function mask(bytes, secrets) {
  const found = [];
  for (const s of secrets) {
    if (!s.length) continue;
    for (let i = bytes.indexOf(s[0]); i >= 0; i = bytes.indexOf(s[0], i + 1)) {
      let k = 1;
      while (k < s.length && bytes[i + k] === s[k]) k++;
      if (k === s.length) found.push([i, i + k]);
    }
  }
  if (!found.length) return bytes;
  const out = bytes.slice();
  for (const [i, j] of found) out.fill(42, i, j);
  return out;
}

// The lines of a body, as read() gives it (null at its end), without their
// line ends, each with whether a line end followed it (false only for what
// is left when the body ends). A line longer than cap bytes is cut there and
// the rest of it dropped, so no more than cap bytes and one read are held.
async function* linesOf(read, cap) {
  let buf = new Uint8Array(0), skipping = false;
  for (;;) {
    const data = await read();
    if (data === null) {
      if (buf.length && !skipping) yield [buf, false];
      return;
    }
    if (!data.length) continue;
    const joined = new Uint8Array(buf.length + data.length);
    joined.set(buf);
    joined.set(data, buf.length);
    buf = joined;
    for (;;) {
      const i = buf.indexOf(10);
      if (i < 0) {
        if (skipping) buf = new Uint8Array(0);
        else if (buf.length > cap) {
          yield [buf.subarray(0, cap), true];
          buf = new Uint8Array(0);
          skipping = true;
        }
        break;
      }
      let line = buf.subarray(0, i);
      buf = buf.subarray(i + 1);
      if (skipping) { skipping = false; continue; }
      if (line.length && line[line.length - 1] === 13) line = line.subarray(0, line.length - 1);
      yield [line.subarray(0, cap), true];
    }
  }
}

// bytes, at most limit of them, not ending inside a UTF-8 character
function cutBytes(piece, limit) {
  if (piece.length <= limit) return piece;
  let i = limit;
  while (i > 0 && (piece[i] & 0xc0) === 0x80) i--;
  return piece.subarray(0, i);
}

// The pieces of a streamed body, as text: its non-empty lines ("lines"), or
// the data of its server-sent events ("sse": the data lines of each event,
// joined by newlines; an event ends at an empty line, and one the body ends
// inside is dropped). Each is masked, then cut to limit bytes. The secrets are bytes.
// (runtime/ports/olnet.py's pieces, for ol run, is the same.)
async function* streamPieces(read, kind, limit, secrets = []) {
  // lines are held a little past the limit: a secret that starts before it is
  // masked whole, and the cut can find a character boundary
  const extra = Math.max(0, ...secrets.map((s) => s.length));
  if (kind === "lines") {
    for await (const [line] of linesOf(read, limit + extra + 4)) {
      if (line.length) yield fromUtf8.decode(cutBytes(mask(line, secrets), limit));
    }
    return;
  }
  let data = [], size = 0, has = false;
  const isData = (l) => l.length >= 4 && l[0] === 100 && l[1] === 97 && l[2] === 116 && l[3] === 97 && (l.length === 4 || l[4] === 58);
  for await (const [line, ended] of linesOf(read, limit + extra + 10)) {
    if (!ended) return;
    if (!line.length) {
      if (has) {
        const all = new Uint8Array(size);
        let at = 0;
        for (const part of data) { all.set(part, at); at += part.length; }
        yield fromUtf8.decode(cutBytes(all, limit));
      }
      data = []; size = 0; has = false;
    } else if (isData(line)) {
      let v = line.subarray(Math.min(5, line.length));
      if (v.length && v[0] === 32) v = v.subarray(1);
      v = mask(v, secrets);
      if (size <= limit) {
        if (has) { data.push(utf8.encode("\n")); size += 1; }
        data.push(v);
        size += v.length;
      }
      has = true;
    }
  }
}

// The relation a stored fact (Olart's s-expression, "(#4:post ...)") is of.
function relOf(fact) {
  const m = /^\(#(\d+):/.exec(fact);
  if (!m) return "";
  const start = m[0].length;
  return fact.slice(start, start + parseInt(m[1], 10));
}

const hex = (bytes) => [...new Uint8Array(bytes)].map((b) => b.toString(16).padStart(2, "0")).join("");
// (a reply to HEAD is the GET's headers)
const bodyless = (request, status) => request.method === "HEAD" || [204, 205, 304].includes(status);
const randomHex = () => hex(crypto.getRandomValues(new Uint8Array(16)));

export class OLProgram {
  constructor(ctx, env) {
    this.ctx = ctx;
    this.env = env;
    this.sql = ctx.storage.sql;
    this.sockets = new Map(); // connection id -> WebSocket
    this.replies = new Map(); // with config.cacheGets: GET target -> reply, until the state changes
    this.streams = new Map(); // an open streamed reply: its request's message -> { stopped, abort }
    this.name = null; // the instance's name: every request says it
    this.registered = false; // whether the index object knows of this instance
    this.started = false; // the first request starts the program: until then an object may be the index's, or refused
  }

  // What is kept under k. (An object that has stored nothing costs nothing:
  // looking makes no table.)
  meta(k) {
    if (!this.hasMeta) {
      this.hasMeta = [...this.sql.exec("SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'ol_meta'")].length > 0;
      if (!this.hasMeta) return undefined;
    }
    return [...this.sql.exec("SELECT v FROM ol_meta WHERE k = ?", k)][0]?.v;
  }

  setMeta(k, v) {
    this.sql.exec("CREATE TABLE IF NOT EXISTS ol_meta (k TEXT PRIMARY KEY, v TEXT NOT NULL)");
    this.sql.exec("INSERT OR REPLACE INTO ol_meta (k, v) VALUES (?, ?)", k, v);
  }

  start() {
    const meta = (k) => this.meta(k);
    const ol = (this.ol = OLServer.load(SERVER));
    this.nets = JSON.parse(ol.nets(), (_, v) => (v && typeof v.int === "string" ? BigInt(v.int) : v));
    this.headersRead = [...ol.headersRead()];
    ol.maxFields(intVar(this.env.OL_MAX_FIELDS, 2000));
    this.portRels = JSON.parse(ol.ports()); // port name -> {out: [...], in: [...]}
    this.sql.exec("CREATE TABLE IF NOT EXISTS ol_meta (k TEXT PRIMARY KEY, v TEXT NOT NULL)");
    this.sql.exec("CREATE TABLE IF NOT EXISTS ol_facts (f TEXT PRIMARY KEY)");
    const decls = ol.stateRelations();
    const schema = JSON.stringify(decls);
    const stored = meta("schema");
    let facts;
    if (stored === undefined) {
      facts = ol.initial();
      this.ctx.storage.transactionSync(() => {
        for (const f of facts) this.sql.exec("INSERT OR IGNORE INTO ol_facts (f) VALUES (?)", f);
        this.sql.exec("INSERT OR REPLACE INTO ol_meta (k, v) VALUES ('schema', ?), ('last_rid', '0')", schema);
      });
      console.log(`ol: a new store, from the program's ${facts.length} initial facts`);
    } else {
      facts = [...this.sql.exec("SELECT f FROM ol_facts")].map((r) => r.f);
      if (stored !== schema) {
        // A new version of the program: the facts of relations it declares
        // as before are kept, those of changed or removed ones are dropped.
        const now = new Map(decls.map((d) => [relOf(d), d]));
        const before = new Map(JSON.parse(stored).map((d) => [relOf(d), d]));
        const keep = (r) => now.has(r) && now.get(r) === before.get(r);
        const dropped = facts.filter((f) => !keep(relOf(f)));
        facts = facts.filter((f) => keep(relOf(f)));
        this.ctx.storage.transactionSync(() => {
          for (const f of dropped) this.sql.exec("DELETE FROM ol_facts WHERE f = ?", f);
          this.sql.exec("INSERT OR REPLACE INTO ol_meta (k, v) VALUES ('schema', ?)", schema);
        });
        console.log(`ol: a new version of the program; ${dropped.length} facts of changed relations dropped`);
      }
    }
    this.version = meta("last_rid") || "0"; // changes with the state: ETags of cached replies
    // ids are never given out twice, also those of ticks that changed nothing,
    // which are stored nowhere: they start at the clock (in milliseconds), and
    // no object runs a tick every millisecond
    ol.restore(facts, Math.max(Number(this.version), Date.now()));
    console.log(`ol: ${facts.length} state facts; ${ol.report()[0]}`);
    this.started = true;
    // no connection survives a restart; boot(rid) is the first tick after it
    if (ol.declared("boot")) this.apply(ol.boot(Date.now()), "boot");
  }

  // A tick's result: store its state change, then send its messages and
  // hand its port facts on. A tick that failed changed nothing; one whose
  // change cannot be stored fails, and the program goes back with it.
  apply(r, what) {
    // (r.why: the tick is kept, but it gave a request no reply that can be sent)
    if (!r.ok || r.why) console.log(`ol: [request ${r.rid}] ${what} failed: ${oneLine(r.why || r.error)}`);
    if (!r.ok) return r;
    if (r.dels.length || r.adds.length) {
      try {
        this.ctx.storage.transactionSync(() => {
          for (const f of r.dels) this.sql.exec("DELETE FROM ol_facts WHERE f = ?", f);
          for (const f of r.adds) this.sql.exec("INSERT OR IGNORE INTO ol_facts (f) VALUES (?)", f);
          this.sql.exec("INSERT OR REPLACE INTO ol_meta (k, v) VALUES ('last_rid', ?)", String(this.ol.lastRid()));
        });
      } catch (e) {
        this.ol.rollback();
        const error = "storage failed, so this tick was rolled back: " + String(e && e.message || e);
        console.log(`ol: [request ${r.rid}] ${what} failed: ${error}`);
        return { ok: false, unstored: true, error, rid: r.rid, conn: r.conn, status: 500, headers: [["Content-Type", "text/plain; charset=utf-8"]],
          why: error,
          body: `the request failed (request ${r.rid} in the server's log)\n`, sends: [], ports: [], dels: [], adds: [] };
      }
      this.version = String(this.ol.lastRid());
      this.replies.clear();
    }
    for (const [conn, text] of r.sends) {
      const ws = this.sockets.get(conn);
      if (ws) try { ws.send(text); } catch (e) { /* closed */ }
    }
    for (const [port, name, text] of r.ports) {
      const cmd = port === "%net" ? "%net" : config.ports[port];
      if (cmd === "%net") this.ctx.waitUntil(this.net(name, text));
      else if (cmd === "%blobs") this.blobCommand(r, name, text);
      // "%access" has no outputs
    }
    return r;
  }

  async fetch(request) {
    const url = new URL(request.url);
    const clock = url.pathname === "/__ol/clock";
    // the index object's requests come from the Worker's cron and from the
    // instances, under a name no visitor can use; it never starts the program
    if (url.pathname.startsWith("/__ol/") && !clock) return this.index(url);
    this.name = config.instances ? request.headers.get("x-ol-instance") : "main";
    if (config.instances && !this.registered) {
      const refused = await this.register();
      if (refused) return refused;
    }
    if (!this.started) this.start();
    if (clock) {
      if (this.ol.declared("clock")) this.apply(this.ol.clock(Date.now()), "clock");
      return new Response("ok\n");
    }
    if ((request.headers.get("Upgrade") || "").toLowerCase() === "websocket") return this.socket(request, url);
    if (url.pathname === "/__blob" || url.pathname.startsWith("/__blob/")) return this.blobUpload(request, url);
    const target = url.pathname + url.search;
    // A reply kept for one visitor is for others only who ask the same: with
    // the same values of the headers the program reads. Not at all for who is
    // signed in or has a cookie, nor if a rule may read any header.
    const hasAuth = Boolean(request.headers.get("x-ol-user") || request.headers.get("Cookie") || request.headers.get("Authorization"));
    const cacheable = config.cacheGets && request.method === "GET" && !hasAuth && !this.headersRead.includes("*");
    const asked = cacheable && JSON.stringify([target, ...this.headersRead.map((h) => request.headers.get(h))]);
    if (cacheable && this.replies.has(asked)) return this.cached(request, this.replies.get(asked));
    let body = "";
    if (request.method !== "GET" && request.method !== "HEAD") {
      // Read capped bytes (+1 to detect overflow) instead of unbounded request.text().
      const raw = await readCapped(request, MAX_BODY + 1);
      if (raw.length > MAX_BODY) return new Response("the request body is too large\n", { status: 413 });
      body = fromUtf8.decode(raw);
    }
    const headers = [...request.headers].filter(([k]) => k !== "upgrade" && k !== "x-ol-until");
    const http = (now) => this.ol.http(now, request.method, target, request.headers.get("Content-Type") || "", body, headers, randomHex());
    const r = this.apply(http(Date.now()), `${request.method} ${target}`);
    const reply = { status: r.status, headers: r.headers, body: r.why && this.env.OL_SHOW_ERRORS === "1" ? r.why : r.body };
    // a tick that said blob_send(rid, id): the file is the body
    if (r.blobSend && r.ok && !r.why) return this.blobReply(request, reply, r.blobSend);
    // only a GET that changed nothing and sets no cookies / private cache control
    const respBlocksCache = reply.headers.some(([k, v]) => {
      const lk = k.toLowerCase();
      return lk === "set-cookie" || (lk === "cache-control" && /private|no-store/i.test(v));
    });
    const quiet = (x) => x.ok && !x.why && !x.dels.length && !x.adds.length && !x.sends.length && !x.ports.length;
    if (cacheable && !respBlocksCache && quiet(r) && this.sameAgain(http, r)) {
      reply.etag = `W/"${config.build}-${this.version}${this.headersRead.length ? "-" + createHash("sha256").update(asked).digest("hex").slice(0, 16) : ""}"`;
      reply.size = reply.body.length + asked.length;
      if (reply.size <= MAX_CACHE_BYTES) this.replies.set(asked, reply);
      let size = 0;
      for (const x of this.replies.values()) size += x.size;
      for (const [k, x] of this.replies) {
        if (this.replies.size <= MAX_CACHE_ENTRIES && size <= MAX_CACHE_BYTES) break;
        this.replies.delete(k);
        size -= x.size;
      }
      return this.cached(request, reply);
    }
    return this.reply(request, reply);
  }

  // Whether the request gets the same reply another time: the same tick with
  // another random value, id and time. A reply that holds one of them, or
  // what was made of it (a token), is for the one who asked. (A tick that
  // changes nothing leaves the program as it was.)
  sameAgain(http, r) {
    const again = http(Date.now() + 86_400_000);
    this.ol.rollback();
    return again.ok && !again.dels.length && !again.adds.length &&
      JSON.stringify([again.status, again.headers, again.body, again.sends, again.ports]) === JSON.stringify([r.status, r.headers, r.body, r.sends, r.ports]);
  }

  // A cached reply: the browser may keep it, and asks again (If-None-Match)
  // each time; until the state changes the answer is 304. A cache between
  // keeps none: it does not know which headers the program reads.
  cached(request, reply) {
    const headers = [...reply.headers.filter(([k]) => !["etag", "cache-control"].includes(k.toLowerCase())), ["ETag", reply.etag], ["Cache-Control", "private, no-cache"]];
    if (request.headers.get("If-None-Match") === reply.etag) return new Response(null, { status: 304, headers });
    return this.reply(request, { ...reply, headers });
  }

  reply(request, { status, headers, body }) {
    const h = new Headers();
    for (const [k, v] of headers) h.append(k, v);
    return new Response(bodyless(request, status) || status === 303 ? null : body, { status, headers: h });
  }

  socket(request, url) {
    // Enforce same-origin WebSocket upgrades to prevent CSWSH with CF_Authorization cookies.
    if (!sameOrigin(request, url)) {
      return new Response("forbidden (cross-origin WebSocket)\n", { status: 403 });
    }
    const [client, server] = Object.values(new WebSocketPair());
    server.accept();
    const r = this.ol.open(Date.now());
    const conn = r.conn;
    this.sockets.set(conn, server);
    if (this.apply(r, `ws #${conn} opened`).unstored) {
      // the program never knew of it, and it has not had the shared state
      this.sockets.delete(conn);
      this.apply(this.ol.close(Date.now(), conn), `ws #${conn} closed`);
      return new Response("storage failed\n", { status: 503 });
    }
    // who opened it, for programs with the access port
    const user = request.headers.get("x-ol-user") || "";
    if (this.portRels && Object.entries(config.ports).some(([p, cmd]) => cmd === "%access" && this.portRels[p]?.in.includes("ws_user"))) {
      this.apply(this.ol.extern(Date.now(), encodeMessage("ws_user", [BigInt(conn), user])), `ws #${conn} user`);
    }
    server.addEventListener("message", (e) => {
      if (typeof e.data !== "string") return;
      if (utf8.encode(e.data).length > MAX_WS_MSG_BYTES) {
        try { server.close(1009, "message too large"); } catch (_) {}
        return;
      }
      try {
        this.apply(this.ol.message(Date.now(), conn, e.data), `ws #${conn} message`);
      } catch (err) {
        console.error(`ws #${conn} message error:`, err);
      }
    });
    // it lasts as long as the sign-in it was opened with; the page asks for
    // another at once, and gets it if the user is still signed in
    const until = Number(request.headers.get("x-ol-until")) * 1000;
    const expiry = until ? setTimeout(() => {
      try { server.close(1008, "sign in again"); } catch (e) { /* already closed */ }
      closed();
    }, Math.min(Math.max(until - Date.now(), 0), 2 ** 31 - 1)) : undefined;
    const closed = () => {
      clearTimeout(expiry);
      if (!this.sockets.has(conn)) return;
      this.sockets.delete(conn);
      // answer the client's close frame, or its socket waits for one
      try { server.close(1000, "closed"); } catch (e) { /* already closed */ }
      this.apply(this.ol.close(Date.now(), conn), `ws #${conn} closed`);
    };
    server.addEventListener("close", closed);
    server.addEventListener("error", closed);
    return new Response(null, { status: 101, webSocket: client });
  }

  // ---------- the index object: which instances exist ----------

  // An instance tells the index object that it exists, once. A new one past
  // the bound is refused, and stores nothing; one that has a state never is
  // (if the index cannot be asked, it asks again with its next request).
  async register() {
    if (this.meta("registered") !== "1") {
      const exists = this.meta("schema") !== undefined;
      let answer;
      try {
        answer = (await instanceOf(this.env, INDEX).fetch(
          "https://ol.internal/__ol/register?name=" + encodeURIComponent(this.name) + (exists ? "&exists=1" : ""), { method: "POST" })).status;
      } catch (e) {
        answer = String(e && e.message || e);
      }
      if (answer !== 200) {
        console.log(`ol: ${this.name} is not in the index of instances: ${answer === 429 ? "there are as many as there may be (OL_MAX_INSTANCES)" : answer}`);
        return exists ? null : new Response(answer === 429 ? "there are too many instances of this app\n" : "try again\n", { status: 503 });
      }
      this.setMeta("registered", "1");
    }
    this.registered = true;
    return null;
  }

  index(url) {
    this.sql.exec("CREATE TABLE IF NOT EXISTS ol_instances (name TEXT PRIMARY KEY)");
    const count = () => Number([...this.sql.exec("SELECT COUNT(*) AS n FROM ol_instances")][0].n);
    const names = (q, ...a) => [...this.sql.exec("SELECT name FROM ol_instances " + q, ...a)].map((r) => r.name);
    if (url.pathname === "/__ol/register") {
      const name = url.searchParams.get("name");
      if (url.searchParams.get("exists") !== "1" && !names("WHERE name = ?", name).length && count() >= intVar(this.env.OL_MAX_INSTANCES, 10000))
        return new Response("too many instances\n", { status: 429 });
      this.sql.exec("INSERT OR IGNORE INTO ol_instances (name) VALUES (?)", name);
      return new Response("ok\n");
    }
    if (url.pathname === "/__ol/next") {
      // the next names for the clock, in order, from where the last ones ended
      // and around: each gets its turn, however many there are
      const limit = intVar(url.searchParams.get("limit"), 400), after = this.meta("cursor") ?? "";
      const next = names("WHERE name > ? ORDER BY name LIMIT ?", after, limit);
      if (next.length < limit) next.push(...names("WHERE name <= ? ORDER BY name LIMIT ?", after, limit - next.length));
      if (next.length) this.setMeta("cursor", next[next.length - 1]);
      return Response.json({ names: next, total: count() });
    }
    return new Response("not found\n", { status: 404 });
  }

  // ---------- the blobs port: files in R2, outside the state ----------

  blobKey(id) {
    return `${this.name}/${id}`;
  }

  // PUT /__blob?name=FILENAME with the file as the body, or a POST of a form
  // (multipart/form-data, any number of files): each is stored under a fresh
  // id (so nothing is ever overwritten), hashed, and the program is told, in
  // a tick of its own, and decides what the file is. A PUT is answered with
  // JSON; a form is sent back to the page it came from.
  async blobUpload(request, url) {
    const bucket = this.env.BLOBS;
    if (!bucket || !Object.values(config.ports).includes("%blobs")) return new Response("this program keeps no files\n", { status: 404 });
    if (request.method !== "PUT" && request.method !== "POST") return new Response("PUT a file here\n", { status: 405 });
    if (!sameOrigin(request, url)) return new Response("forbidden (cross-origin upload)\n", { status: 403 });
    const user = request.headers.get("x-ol-user") || "";
    const ctype0 = request.headers.get("Content-Type") || "";
    const isForm = ctype0.toLowerCase().startsWith("multipart/form-data");
    // read with a bound, whatever length it says or does not say it has; a
    // form may have some more around its files
    const max = MAX_BLOB_BYTES + (isForm ? 1 << 16 : 0), large = () => new Response("upload too large\n", { status: 413 });
    if (parseInt(request.headers.get("Content-Length") || "0", 10) > max) return large();
    const body = await readCapped(request, max + 1);
    if (body.length > max) return large();
    const refused = (r) => new Response(this.env.OL_SHOW_ERRORS === "1" ? `the program did not accept the file:\n${r.error}` : `the program did not accept the file (request ${r.rid} in the server's log)\n`, { status: 500 });
    if (isForm) {
      let files;
      try {
        files = [...await new Response(body, { headers: { "Content-Type": ctype0 } }).formData()].map(([, v]) => v);
      } catch (e) {
        return new Response("not a multipart form\n", { status: 400 });
      }
      // all of them are looked at before any is stored
      files = files.filter((v) => v instanceof File && !(v.size === 0 && v.name === ""));
      if (files.length > MAX_BLOB_FILES) return new Response("too many files\n", { status: 413 });
      if (files.reduce((n, f) => n + f.size, 0) > MAX_BLOB_BYTES) return large();
      if (files.some((f) => f.name.length > MAX_BLOB_NAME)) return new Response("a file's name is too long\n", { status: 400 });
      const stored = [];
      for (const f of files) stored.push(await this.storeBlob(bucket, f.name || "file", f.type, user, await f.arrayBuffer()));
      const failed = stored.find((r) => r.error);
      if (failed) return refused(failed);
      // Restrict redirect to a safe same-origin relative path (prevents open redirect).
      let back = "./";
      const ref = request.headers.get("Referer");
      if (ref) {
        try {
          const ru = new URL(ref);
          if (ru.origin === url.origin && ru.pathname.startsWith("/") && !ru.pathname.startsWith("//")) {
            back = ru.pathname + ru.search;
          }
        } catch (_) {}
      }
      return new Response(null, { status: 303, headers: { Location: back } });
    }
    let rawName = url.searchParams.get("name");
    if (!rawName) {
      try { rawName = decodeURIComponent(url.pathname.slice("/__blob/".length)); }
      catch (_) { return new Response("invalid blob filename encoding\n", { status: 400 }); }
    }
    const name = rawName || "file";
    if (name.length > MAX_BLOB_NAME) return new Response("the file's name is too long\n", { status: 400 });
    const r = await this.storeBlob(bucket, name, ctype0, user, body);
    if (r.error) return refused(r);
    return Response.json({ id: r.id, name, bytes: r.bytes, sha256: r.sha256 });
  }

  // stores one file under a fresh id and tells the program; a tick that fails
  // removes the file again
  async storeBlob(bucket, name, type, user, body) {
    const id = randomHex(), bytes = body.byteLength;
    const ctype = /^[\x20-\x7e]{1,255}$/.test(type) ? type : "application/octet-stream";
    const sha256 = hex(await crypto.subtle.digest("SHA-256", body));
    await bucket.put(this.blobKey(id), body, { httpMetadata: { contentType: ctype }, customMetadata: { name, user } });
    let r;
    try {
      r = this.apply(
        this.ol.extern(Date.now(), encodeMessage("blob_stored", [id, user, name, ctype, BigInt(bytes), sha256])),
        `blob ${id} (${bytes} bytes)`);
    } finally {
      if (!r || !r.ok) await bucket.delete(this.blobKey(id));
    }
    return r.ok ? { id, bytes, sha256 } : { id, rid: r.rid, error: r.error };
  }

  blobCommand(r, name, text) {
    const [, fields] = decodeMessage(text);
    if (name === "blob_send") {
      r.blobSend = String(fields[0]); // answers the request whose tick this is, if it is one's
    } else if (name === "blob_delete") {
      const id = String(fields[0]);
      if (this.env.BLOBS) this.ctx.waitUntil(this.env.BLOBS.delete(this.blobKey(id)));
    }
  }

  async blobReply(request, reply, id) {
    const obj = this.env.BLOBS ? await this.env.BLOBS.get(this.blobKey(id)) : null;
    if (!obj) return new Response("no such file\n", { status: 404 });
    const h = new Headers();
    for (const [k, v] of reply.headers) if (k.toLowerCase() !== "content-type") h.append(k, v);
    const ct = reply.headers.find(([k]) => k.toLowerCase() === "content-type");
    const ctype = ct && ct[1] !== "" ? ct[1] : obj.httpMetadata?.contentType || "application/octet-stream";
    const essence = ctype.split(";")[0].trim().toLowerCase();
    const safeInline = new Set(["image/png", "image/jpeg", "image/webp", "image/gif", "text/plain", "application/pdf"]);
    h.set("Content-Type", ctype);
    h.set("Content-Security-Policy", "sandbox; default-src 'none'");
    if (!safeInline.has(essence) && !h.has("Content-Disposition")) {
      h.set("Content-Disposition", "attachment");
    }
    h.set("Content-Length", String(obj.size));
    h.set("ETag", obj.httpEtag);
    return new Response(bodyless(request, reply.status) ? null : obj.body, { status: reply.status, headers: h });
  }

  // ---------- the net port ----------

  // A [to net] request, built from its contract alone (runtime/ports/olnet.py
  // does the same for ol run); the reply comes back as the event NAME_reply,
  // and its JSON data (reply json(...)) is decoded by the verified decoder.
  //
  // A streamed reply (the contract's stream: "sse" or "lines") that is 2xx
  // comes back piece by piece, as NAME_chunk(fields..., seq, status, piece);
  // NAME_reply(fields..., status, "") ends it (status 0 and the reason, if it
  // broke). Each piece's tick runs before the next piece is read, so the
  // object holds one piece of a stream however long it goes on, and the
  // service is slowed to the program's pace. NAME_stop(fields...) closes the
  // stream with those fields; a request with the fields of a stream that is
  // still open is not made.
  async net(name, text) {
    const c = this.nets[name];
    if (!c) {
      // NAME_stop: close that stream (synchronously: a piece's tick that
      // stops its stream has done so before the next piece is read)
      const base = name.endsWith("_stop") ? name.slice(0, -5) : "";
      const st = this.nets[base]?.stream ? this.streams.get(base + text.slice(name.length)) : undefined;
      if (st) { st.stopped = true; st.abort.abort(); }
      return;
    }
    const [, fields] = decodeMessage(text);
    const secrets = []; // those the request has, as bytes
    let status = 0, body = "";
    let st = null;
    if (c.stream) {
      if (this.streams.has(text)) return; // already open with these fields
      if (this.streams.size >= MAX_STREAMS) {
        this.apply(this.ol.extern(Date.now(), encodeMessage(name + "_reply", [...fields, 0, `too many open streams (${MAX_STREAMS})`])), `${name}_reply`);
        return;
      }
      st = { stopped: false, abort: new AbortController() };
      this.streams.set(text, st);
    }
    // The whole of a request and its reply (a stream: until its reply begins)
    // within the deadline, however slowly the service answers. ended is a
    // promise that fails then, for what does not heed the signal.
    const abort = st ? st.abort : new AbortController();
    const within = intVar(this.env.OL_NET_DEADLINE, NET_DEADLINE);
    let late = false;
    const deadline = setTimeout(() => { late = true; abort.abort(); }, within * 1000);
    const ended = new Promise((_, no) => abort.signal.addEventListener("abort", () => no(new Error("ended"))));
    ended.catch(() => {});
    try {
      const values = new Map(c.fields.map((f, i) => [f, fields[i]]).concat(c.fixed));
      const target = new URL(c.url);
      // a host NAME.internal is the Worker's binding NAME (a Durable Object or
      // Container namespace), one object per instance: a request to it crosses
      // no network. Anything else is the network.
      let send = (u, init) => fetch(u, init), bound = false;
      if (target.hostname.endsWith(".internal")) {
        const binding = target.hostname.slice(0, -".internal".length).toUpperCase().replace(/-/g, "_");
        const ns = this.env[binding];
        if (!ns || typeof ns.idFromName !== "function") throw new Error(`no binding ${binding} for ${target.hostname} (wrangler.toml)`);
        const stub = ns.get(ns.idFromName(this.name));
        send = (u, init) => stub.fetch(u, init);
        bound = true;
      }
      const headers = {};
      for (const [h, parts] of c.headers) {
        if (reservedHeader(h)) throw new Error(`a request does not set the header ${h}`);
        headers[h] = parts.map(([kind, x]) => {
          if (kind !== "secret") return x;
          if (!bound && !secretsMayGoTo(target, this.env)) throw new Error(`the secret ${x} goes over https:// only (or to a host in OL_NET_ALLOW_HTTP_SECRETS)`);
          if (typeof this.env[x] !== "string") throw new Error(`the secret ${x} is not set (wrangler secret put ${x})`);
          // without the line end a file left on it, which a header drops too:
          // the reply is searched for what is sent
          const s = this.env[x].replace(/^[\t\n\r ]+|[\t\n\r ]+$/g, "");
          if (!sendable(s)) throw new Error(`the secret ${x} has a character no header can carry`);
          secrets.push(utf8.encode(s));
          return s;
        }).join("");
        // (without the value: it may have a secret)
        if (!sendable(headers[h])) throw new Error(`the value of the header ${h} has a character no header can carry`);
      }
      let url = c.url, data;
      const query = () => {
        const q = new URLSearchParams([...values].map(([f, v]) => [f, String(v)])).toString();
        if (q) url += (url.includes("?") ? "&" : "?") + q;
      };
      if (c.blob) {
        // the body is a file of the blobs port; the fields go in the query string
        const obj = this.env.BLOBS ? await this.env.BLOBS.get(this.blobKey(String(values.get(c.blob)))) : null;
        if (!obj) throw new Error(`no file ${values.get(c.blob)} for the body of ${name}`);
        query();
        data = obj.body;
        headers["Content-Type"] = obj.httpMetadata?.contentType || "application/octet-stream";
        headers["Content-Length"] = String(obj.size);
      } else if (c.body !== null && c.body !== undefined) {
        // a template of the fields: each {{name}} is its value, JSON-encoded
        data = c.body.replace(/\{\{([A-Za-z_][A-Za-z0-9_]*)\}\}/g, (_, f) => {
          if (!values.has(f)) throw new Error(`the body template of ${name} has {{${f}}}, which is not one of its fields`);
          return jsonValue(values.get(f));
        });
        if (!Object.keys(headers).some((h) => h.toLowerCase() === "content-type")) headers["Content-Type"] = "application/json";
      } else if (c.method === "GET" || c.method === "DELETE") {
        query();
      } else {
        data = "{" + [...values].map(([f, v]) => JSON.stringify(f) + ":" + jsonValue(v)).join(",") + "}";
        if (!Object.keys(headers).some((h) => h.toLowerCase() === "content-type")) headers["Content-Type"] = "application/json";
      }
      // no redirects: a request (and its secret) only ever goes to the contract's URL
      const res = await Promise.race([send(url, { method: c.method, headers, body: data, redirect: "manual", signal: abort.signal }), ended]);
      status = res.status;
      if (st && res.ok && res.body) {
        // from here the stream's own bounds hold
        clearTimeout(deadline);
        const reader = res.body.getReader();
        // a read that waits longer than STREAM_IDLE ends the stream, and so
        // does one that waits for the rest of a piece longer than PIECE_WAIT
        let idle, since = Date.now();
        const read = async () => {
          const wait = Math.min(STREAM_IDLE, Math.max(since + PIECE_WAIT - Date.now(), 0));
          const why = wait < STREAM_IDLE ? `no whole piece within ${PIECE_WAIT / 1000} s` : `no data for ${STREAM_IDLE / 1000} s`;
          const timeout = new Promise((_, no) => { idle = setTimeout(() => no(new Error(why)), wait); });
          try {
            const { done, value } = await Promise.race([reader.read(), timeout, ended]);
            return done ? null : value;
          } finally {
            clearTimeout(idle);
          }
        };
        try {
          let seq = 0;
          for await (const piece of streamPieces(read, c.stream, STREAM_PIECE, secrets)) {
            if (st.stopped) break;
            // the piece's tick, before anything more is read
            this.apply(this.ol.extern(Date.now(), encodeMessage(name + "_chunk", [...fields, seq++, status, piece])), `${name}_chunk`);
            if (st.stopped) break;
            since = Date.now();
          }
        } catch (e) {
          if (!st.stopped) {
            status = 0;
            body = "the stream broke: " + String(e && e.message || e);
          }
        } finally {
          reader.cancel().catch(() => {});
        }
      } else {
        // read a little past the cut, so a secret that starts before it is read whole
        const extra = Math.max(0, ...secrets.map((s) => s.length));
        body = fromUtf8.decode(mask(await readCapped(res, MAX_BODY + extra, ended), secrets));
      }
    } catch (e) {
      if (!(st && st.stopped && status)) {
        status = 0;
        body = st && st.stopped ? "closed before the reply began" : late ? `no whole reply within ${within} s` : String(e && e.message || e);
      }
    } finally {
      clearTimeout(deadline);
      if (st) this.streams.delete(text);
    }
    // (an error's text too may quote what was sent.) The bound is in bytes, as ol run's is
    body = fromUtf8.decode(cutBytes(mask(utf8.encode(body), secrets), MAX_BODY));
    const reply = (st, b) => this.apply(this.ol.extern(Date.now(), encodeMessage(name + "_reply", [...fields, st, b])), `${name}_reply`);
    try {
      reply(status, body);
    } catch (e) {
      // the tick could not take the reply in (a body too large for it):
      // the program still learns that its request is over
      reply(0, "the reply could not be read: " + String(e && e.message || e));
    }
  }
}
