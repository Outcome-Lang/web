// Requests and replies: what the Worker refuses, and what it adds. The rules
// are ol run's (runtime/src/server.ml: own_site, admit_event, respond_public).
import test from "node:test";
import assert from "node:assert/strict";
import { deploy, form, logged } from "./harness.mjs";

const said = (app) => app.stores.get("main")?.facts().filter((f) => f.includes(":msg ")).length ?? 0;

test("a page of another site cannot post", async () => {
  const app = await deploy("site");
  const cases = [
    [{}, true], // no browser
    [{ Origin: "https://app.test" }, true],
    [{ Origin: "https://evil.example" }, false],
    [{ Origin: "null" }, false],
    [{ "Sec-Fetch-Site": "same-origin", Origin: "https://app.test" }, true],
    [{ "Sec-Fetch-Site": "none" }, true],
    [{ "Sec-Fetch-Site": "same-site", Origin: "https://app.test" }, false],
    [{ "Sec-Fetch-Site": "cross-site" }, false],
    [{ "Sec-Fetch-Site": "cross-site, same-origin" }, false],
  ];
  let n = 0;
  await logged(async () => {
    for (const [headers, ok] of cases) {
      const r = await app.fetch("/say", form({ t: "x" }, headers));
      assert.equal(r.status, ok ? 303 : 403, JSON.stringify(headers));
      if (ok) n++;
      assert.equal(said(app), n);
    }
    for (const method of ["PUT", "DELETE", "PATCH"])
      assert.equal((await app.fetch("/say", { method, headers: { Origin: "https://evil.example" } })).status, 403, method);
  });
  // reading is not refused: a link from another site works
  assert.equal((await app.fetch("/", { headers: { "Sec-Fetch-Site": "cross-site" } })).status, 200);
});

test("OL_ALLOW_CROSS_ORIGIN_POST=1 lets them in, and nothing else does", async () => {
  await logged(async () => {
    for (const [v, status] of [["1", 303], ["0", 403], ["", 403], ["true", 403]]) {
      const app = await deploy("site", { OL_ALLOW_CROSS_ORIGIN_POST: v });
      assert.equal((await app.fetch("/say", form({ t: "x" }, { Origin: "https://partner.example" }))).status, status, v);
    }
  });
});

test("fields, headers and cookies are counted before any becomes a fact", async () => {
  const app = await deploy("site");
  const fields = (n) => Array.from({ length: n }, (_, i) => `t${i}=`).join("&");
  const post = (body, type = "application/x-www-form-urlencoded", path = "/say") => app.fetch(path, { method: "POST", headers: { "Content-Type": type }, body });
  await logged(async () => {
    assert.equal((await post(fields(2000))).status, 303);
    for (const type of ["application/x-www-form-urlencoded", "Application/X-WWW-Form-URLEncoded; charset=UTF-8"]) {
      const r = await post(fields(2001), type);
      assert.equal(r.status, 413, type);
      assert.equal(await r.text(), "the request has more than 2000 form fields\n");
    }
    assert.equal((await post(fields(1500), undefined, "/say?" + fields(501))).status, 413);
    assert.equal((await post("&".repeat(2001))).status, 413);
    assert.equal((await post(fields(2001), "text/plain")).status, 303, "no form");
    assert.equal((await app.fetch("/", { headers: { Cookie: "a=;".repeat(2001) } })).status, 431);
    const many = new Headers();
    for (let i = 0; i < 2001; i++) many.set("x-" + i, "");
    assert.equal((await app.fetch("/", { headers: many })).status, 431);
    assert.equal((await app.fetch("/", { headers: { "X-Long": "x".repeat(70_000) } })).status, 431);
  });
  const small = await deploy("site", { OL_MAX_FIELDS: "3" });
  await logged(async () => {
    assert.equal((await small.fetch("/say", { ...form({ t: "", a: "", b: "" }) })).status, 303);
    assert.equal((await small.fetch("/say", { ...form({ t: "", a: "", b: "", c: "" }) })).status, 413);
  });
});

test("a form is a form, however its media type is written", async () => {
  const app = await deploy("site");
  await app.fetch("/say", form({ t: "hello" }, { "Content-Type": "Application/X-WWW-FORM-URLENCODED" }));
  assert.equal(said(app), 1);
});

test("a failure's reason is in the log, and not in the reply", async () => {
  const app = await deploy("site");
  let r, text;
  const lines = await logged(async () => { r = await app.fetch("/broken"); text = await r.text(); });
  assert.equal(r.status, 500);
  const [, n] = /^the request failed \(request (\d+) in the server's log\)\n$/.exec(text) || assert.fail(text);
  assert.ok(lines.some((l) => l.includes(`[request ${n}]`) && l.includes("alice")), lines.join("\n"));
  await logged(async () => {
    for (const p of ["/framing", "/none", "/status/99"]) {
      r = await app.fetch(p);
      assert.equal(r.status, 500, p);
      assert.match(await r.text(), /^the request failed \(request \d+/, p);
    }
    const dev = await deploy("site", { OL_SHOW_ERRORS: "1" });
    assert.match(await dev.text("/broken"), /alice/);
    assert.match(await dev.text("/framing"), /the platform sets Content-Length itself/);
  });
});

test("an object that cannot start does not say why", async () => {
  const app = await deploy("site");
  await app.fetch("/");
  // a stored fact that this program does not have
  app.stores.get("main").db.exec("DELETE FROM ol_facts; INSERT INTO ol_facts (f) VALUES ('(#4:note (z 1) #5:alice)')");
  app.restart();
  const lines = await logged(async () => {
    const r = await app.fetch("/");
    assert.equal(r.status, 500);
    assert.equal(await r.text(), "the request failed\n");
  });
  assert.ok(lines.some((l) => l.includes("alice")), lines.join("\n"));
});

test("every reply is nosniff, and a program may have a policy", async () => {
  const app = await deploy("site");
  await logged(async () => {
    for (const p of ["/", "/app.css", "/broken", "/__ol/clock", "/csp"])
      assert.equal((await app.fetch(p)).headers.get("X-Content-Type-Options"), "nosniff", p);
  });
  const r = await app.fetch("/csp");
  assert.equal(r.status, 200);
  assert.equal(r.headers.get("Content-Security-Policy"), "default-src 'none'");
});

test("statuses without a body, and HEAD, have none; 1xx is no reply", async () => {
  const app = await deploy("site");
  for (const s of [204, 205, 304]) {
    const r = await app.fetch("/status/" + s);
    assert.equal(r.status, s);
    assert.equal(r.body, null);
  }
  await logged(async () => { for (const s of [100, 101, 199, 600]) assert.equal((await app.fetch("/status/" + s)).status, 500, String(s)); });
  const r = await app.fetch("/status/200", { method: "HEAD" });
  assert.equal(r.status, 200);
  assert.equal(await r.text(), "");
});
