// Cloudflare Access: what is behind it, and what the program sees of it.
// (access.mjs has the assertions that are and are not believed.)
import test from "node:test";
import assert from "node:assert/strict";
import { deploy, logged } from "./harness.mjs";

const team = "team.example.cloudflareaccess.com", aud = "aud-123";
const rsa = { name: "RSASSA-PKCS1-v1_5", modulusLength: 2048, publicExponent: new Uint8Array([1, 0, 1]), hash: "SHA-256" };
const pair = await crypto.subtle.generateKey(rsa, true, ["sign", "verify"]);
const jwk = { ...(await crypto.subtle.exportKey("jwk", pair.publicKey)), kid: "k1" };
const b64 = (s) => Buffer.from(s).toString("base64url");
async function token({ kid = "k1", for: seconds = 600 } = {}) {
  const now = Math.floor(Date.now() / 1000);
  const body = b64(JSON.stringify({ alg: "RS256", kid })) + "." + b64(JSON.stringify({ aud, iss: `https://${team}`, exp: now + seconds, email: "ann@example.org" }));
  return body + "." + b64(new Uint8Array(await crypto.subtle.sign(rsa.name, pair.privateKey, Buffer.from(body))));
}
// the team's published keys, as certs() answers now
let certs, asked = 0;
globalThis.fetch = async (url) => {
  assert.equal(String(url), `https://${team}/cdn-cgi/access/certs`);
  asked++;
  return certs();
};
const good = () => Response.json({ keys: [jwk] });
const on = { ACCESS_TEAM_DOMAIN: team, ACCESS_AUD: aud };

test("nothing is served without an assertion, the static files neither", async () => {
  certs = good;
  const app = await deploy("site", on);
  for (const p of ["/", "/app.css", "/.well-known/security.txt"]) assert.equal((await app.fetch(p)).status, 403, p);
  const r = await app.fetch("/app.css", { headers: { "Cf-Access-Jwt-Assertion": await token() } });
  assert.equal(r.status, 200);
  assert.match(r.headers.get("Cache-Control"), /private/, "and no shared cache keeps them");
  const open = await deploy("site");
  assert.match((await open.fetch("/app.css")).headers.get("Cache-Control"), /public/);
});

test("the program sees the user, and none of what signed them in", async () => {
  certs = good;
  const app = await deploy("site", on);
  const t = await token();
  await app.fetch("/seen", { headers: {
    "Cf-Access-Jwt-Assertion": t, "Cf-Access-Client-Secret": "service-secret", "x-ol-user": "evil@example.org", "x-ol-until": "1", "X-Note": "hi",
    Cookie: `theme=dark; CF_Authorization=${t}; CF_AppSession=abc; lang=en` } });
  const facts = app.stores.get("main").facts().filter((f) => f.includes(":seen ")).join("\n");
  assert.match(facts, /x-ol-user.*ann@example\.org/);
  assert.match(facts, /x-note.*hi/);
  assert.match(facts, /theme=dark; lang=en/);
  for (const secret of [t, "service-secret", "CF_", "evil", "cf-access", "x-ol-until"]) assert.ok(!facts.includes(secret), secret.slice(0, 20));
});

test("the Access headers a client makes up do not reach the program when Access is off", async () => {
  const app = await deploy("site");
  await app.fetch("/seen", { headers: { "Cf-Access-Authenticated-User-Email": "boss@example.org" } });
  assert.ok(!app.stores.get("main").facts().join().includes("boss"));
});

test("while the team's keys cannot be had, forged tokens do not each ask for them", async () => {
  certs = () => new Response("down", { status: 503 });
  const app = await deploy("site", on);
  asked = 0;
  await logged(async () => { for (let i = 0; i < 20; i++) assert.equal((await app.fetch("/", { headers: { "Cf-Access-Jwt-Assertion": await token({ kid: "k" + i }) } })).status, 403); });
  assert.ok(asked <= 2, `asked ${asked} times`);
});

test("keys that cannot be read do not hide the others, and an outage does not end sessions at once", async (t) => {
  certs = () => Response.json({ keys: [{ kid: "odd", kty: "EC" }, jwk] });
  const app = await deploy("site", on);
  const headers = { "Cf-Access-Jwt-Assertion": await token({ for: 90 * 3600 }) };
  assert.equal((await app.fetch("/", { headers })).status, 200);
  certs = () => { throw new Error("unreachable"); };
  const real = Date.now;
  t.after(() => { Date.now = real; });
  Date.now = () => real() + 2 * 3600_000;
  await logged(async () => assert.equal((await app.fetch("/", { headers })).status, 200, "the keys known are good for a day"));
  Date.now = () => real() + 30 * 3600_000;
  await logged(async () => assert.equal((await app.fetch("/", { headers })).status, 403, "and no longer"));
});

test("a connection ends when the sign-in it was opened with does", async () => {
  certs = good;
  const app = await deploy("site", on);
  const short = await app.socket("/ws", { "Cf-Access-Jwt-Assertion": await token({ for: 1 }) });
  const long = await app.socket("/ws", { "Cf-Access-Jwt-Assertion": await token() });
  await new Promise((r) => setTimeout(r, 1300));
  const [ended, open] = [short.closedWith, long.closedWith];
  long.emit("close"); // (its timer would keep this test from ending)
  assert.equal(ended?.[0], 1008);
  assert.equal(open, null);
  assert.equal((await app.socket("/ws")).status, 403);
});
