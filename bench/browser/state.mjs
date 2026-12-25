// Browser core (ol.js) with large state, in node: bench/browser/bench.js
// (what it measures and checks) on the clients runtime/bench/browser_state.exe
// writes.
//
//   bash scripts/wasmrt.sh 'cd runtime && dune build web/olweb.bc.js bench/browser_state.exe'
//   mkdir -p scratch/browser && bash scripts/wasmrt.sh 'runtime/_build/default/bench/browser_state.exe scratch/browser 1000 10000 27000 100000'
//   node bench/browser/state.mjs scratch/browser 1000 10000 27000 100000
//
// OL_WEB_JS points at another ol.js build. OL_STATE_ONLY=1 skips the shared
// copies, OL_COPY_ONLY=1 the states. Run it through benchq (-Kind light or
// headless); bench/browser/chrome.mjs runs the same in headless Chrome.
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const require = createRequire(import.meta.url);
const { OL } = require(resolve(process.env.OL_WEB_JS || "runtime/_build/default/web/olweb.bc.js"));
require(join(dirname(fileURLToPath(import.meta.url)), "bench.js"));
const [dir, ...sizes] = process.argv.slice(2);
globalThis.olStateBench(OL, name => readFileSync(resolve(dir, name), "utf8"), sizes.map(Number), console.log,
  { stateOnly: !!process.env.OL_STATE_ONLY, copyOnly: !!process.env.OL_COPY_ONLY });
