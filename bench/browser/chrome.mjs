// bench/browser/bench.js in headless Chrome (the zenika/alpine-chrome
// image: no window): writes DIR/chrome/page.html, which loads ol.js,
// bench.js and the clients runtime/bench/browser_state.exe wrote to DIR (as
// scripts, so the page needs no server), opens it with --dump-dom and prints
// what the benchmark logged.
//
//   node bench/browser/chrome.mjs scratch/browser 1000 27000 100000
//
// OL_WEB_JS, OL_STATE_ONLY and OL_COPY_ONLY as for state.mjs. Run it
// through benchq (-Kind light or headless).
import { copyFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { execFileSync } from "node:child_process";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const here = dirname(fileURLToPath(import.meta.url));
const [dir, ...sizes] = process.argv.slice(2);
const out = resolve(dir, "chrome");
mkdirSync(out, { recursive: true });
copyFileSync(resolve(process.env.OL_WEB_JS || "runtime/_build/default/web/olweb.bc.js"), join(out, "ol.js"));
copyFileSync(join(here, "bench.js"), join(out, "bench.js"));
const files = {};
for (const n of sizes) for (const ext of ["olc", "plan"]) {
  const name = `state-${n}.${ext}`;
  if (existsSync(resolve(dir, name))) files[name] = readFileSync(resolve(dir, name), "utf8");
}
writeFileSync(join(out, "data.js"), "window.OL_FILES = " + JSON.stringify(files) + ";\n");
const opts = { stateOnly: !!process.env.OL_STATE_ONLY, copyOnly: !!process.env.OL_COPY_ONLY };
writeFileSync(join(out, "page.html"), `<!doctype html><meta charset="utf-8"><pre id="out"></pre>
<script src="ol.js"></script><script src="bench.js"></script><script src="data.js"></script>
<script>
const lines = [];
try { olStateBench(OL, n => OL_FILES[n], ${JSON.stringify(sizes.map(Number))}, s => lines.push(s), ${JSON.stringify(opts)}); }
catch (e) { lines.push("error " + e); }
lines.push("user agent: " + navigator.userAgent);
document.getElementById("out").textContent = "BEGIN\\n" + lines.join("\\n") + "\\nEND";
</script>
`);
const dom = execFileSync("docker", ["run", "--rm", "-v", `${out}:/data`, "zenika/alpine-chrome:124",
  "--no-sandbox", "--headless", "--disable-gpu", "--allow-file-access-from-files", "--dump-dom", "file:///data/page.html"],
  { encoding: "utf8", maxBuffer: 1 << 26, stdio: ["ignore", "pipe", "inherit"] });
const m = /BEGIN\n([\s\S]*?)\nEND/.exec(dom.replace(/&amp;/g, "&").replace(/&lt;/g, "<").replace(/&gt;/g, ">"));
if (!m) { console.log("no result in the page:\n" + dom.slice(0, 2000)); process.exit(1); }
console.log(m[1]);
