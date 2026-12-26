// ol-cloudflare --static DIR: which files a Worker serves.
import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { workerDir } from "./harness.mjs";

test("files and folders whose names begin with a dot are left out, but for /.well-known", async () => {
  const { files } = await import(pathToFileURL(resolve(workerDir("site"), "ol-files.js")).href);
  assert.deepEqual(Object.keys(files).sort(), ["/.well-known/security.txt", "/app.css"]);
  assert.ok(!readFileSync(resolve(workerDir("site"), "ol-files.js"), "utf8").includes("EXAMPLE=1"));
});
