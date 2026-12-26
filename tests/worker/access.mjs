// The Worker's Cloudflare Access check, through its real fetch handler:
//
//   node tests/worker/access.mjs DEPLOY_DIR
//
// DEPLOY_DIR is an output of ol-cloudflare. The team's published keys
// are served by a patched fetch, tokens are signed here, and a fake Durable
// Object namespace reports the headers the program would see. Every case
// prints its status and what reached the object; the script exits 1 if any
// forged, expired, unsigned or mis-addressed assertion got through, or a
// valid one did not.

import { pathToFileURL } from "node:url";
import { resolve } from "node:path";

const dir = process.argv[2];
if (!dir) { console.error("usage: node access.mjs DEPLOY_DIR"); process.exit(2); }
const worker = (await import(pathToFileURL(resolve(dir, "worker.js")).href)).default;

const team = "team.example.cloudflareaccess.com", aud = "aud-123";
const rsa = { name: "RSASSA-PKCS1-v1_5", modulusLength: 2048, publicExponent: new Uint8Array([1, 0, 1]), hash: "SHA-256" };
const kp = await crypto.subtle.generateKey(rsa, true, ["sign", "verify"]);
const other = await crypto.subtle.generateKey(rsa, true, ["sign", "verify"]);
const jwk = await crypto.subtle.exportKey("jwk", kp.publicKey);
const b64 = (s) => Buffer.from(s).toString("base64url");
async function token(payload, key = kp.privateKey, kid = "k1") {
  const h = b64(JSON.stringify({ alg: "RS256", kid })), p = b64(JSON.stringify(payload));
  const sig = await crypto.subtle.sign({ name: "RSASSA-PKCS1-v1_5" }, key, new TextEncoder().encode(h + "." + p));
  return h + "." + p + "." + Buffer.from(sig).toString("base64url");
}
const realFetch = globalThis.fetch;
globalThis.fetch = async (url, opts) => {
  if (String(url) === `https://${team}/cdn-cgi/access/certs`) return Response.json({ keys: [{ ...jwk, kid: "k1", use: "sig", alg: "RS256" }] });
  return realFetch(url, opts);
};

let seen = null;
const env = {
  ACCESS_TEAM_DOMAIN: team, ACCESS_AUD: aud,
  OL: { idFromName: (n) => n, get: (n) => ({ fetch: async (r, i) => { const req = r instanceof Request ? r : new Request(r, i); seen = { name: n, user: req.headers.get("x-ol-user") }; return new Response("ok"); } }) },
};
const now = Math.floor(Date.now() / 1000);
const good = { aud, iss: `https://${team}`, exp: now + 600, email: "andrew@example.org" };
let failed = 0;
async function go(label, headers, expectUser) {
  seen = null;
  const r = await worker.fetch(new Request("https://app.example/i/c1/page?x=1", { headers }), env);
  const user = seen ? seen.user : null;
  const ok = expectUser === null ? r.status === 403 && !seen : r.status === 200 && user === expectUser;
  if (!ok) failed++;
  console.log((ok ? "ok   " : "FAIL ") + label.padEnd(30) + r.status + (seen ? `  user=${user}` : "  (not reached)"));
}
await go("no token", {}, null);
await go("forged x-ol-user, no token", { "x-ol-user": "evil@x" }, null);
await go("valid token", { "Cf-Access-Jwt-Assertion": await token(good) }, "andrew@example.org");
await go("valid token, forged header", { "Cf-Access-Jwt-Assertion": await token(good), "x-ol-user": "evil@x" }, "andrew@example.org");
await go("valid token via cookie", { Cookie: "a=b; CF_Authorization=" + await token({ ...good, aud: [aud], email: "c@example.org" }) }, "c@example.org");
await go("expired", { "Cf-Access-Jwt-Assertion": await token({ ...good, exp: now - 5 }) }, null);
await go("wrong audience", { "Cf-Access-Jwt-Assertion": await token({ ...good, aud: "other" }) }, null);
await go("wrong issuer", { "Cf-Access-Jwt-Assertion": await token({ ...good, iss: "https://evil.example" }) }, null);
await go("wrong key", { "Cf-Access-Jwt-Assertion": await token(good, other.privateKey) }, null);
await go("unknown kid", { "Cf-Access-Jwt-Assertion": await token(good, kp.privateKey, "k9") }, null);
await go("alg none", { "Cf-Access-Jwt-Assertion": b64(JSON.stringify({ alg: "none" })) + "." + b64(JSON.stringify(good)) + "." }, null);
await go("garbage", { "Cf-Access-Jwt-Assertion": "x.y.z" }, null);
await go("no email in a valid token", { "Cf-Access-Jwt-Assertion": await token({ aud, iss: `https://${team}`, exp: now + 600 }) }, null);
console.log(failed ? `${failed} case(s) failed` : "access: every case as expected");
process.exit(failed ? 1 : 0);
