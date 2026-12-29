# outcome-lang-web

[Outcome Lang](https://github.com/Outcome-Lang/outcome-lang) in the browser and on Cloudflare: the browser client (`ol.js`, the page renderer `ol-dom.js`), the verified core as a JavaScript server (`olserve.js`), and `ol-cloudflare`, which compiles and proves a program and writes it as a Cloudflare Worker with Durable Objects.

*(The interactive documentation playground, `runtime/play/`, stays in `outcome-lang`.)*

## Layout

| Path | Contents |
| --- | --- |
| `web/` | `ol-dom.js` reactive DOM renderer, `olweb.ml` browser `js_of_ocaml` target, `olserve.ml` JS server core |
| `cloudflare/` | The Worker and Durable Object (`worker.js`), and `ol-cloudflare`, which writes them for a program (`ol_cloudflare.ml`, `cloudflare.ml`) |
| `examples/todo_live/` | Live WebSocket server + browser reactive client example |
| `examples/casefile/` | Cloudflare Workers + R2 blobs + Access example |
| `tests/` | Browser loader/key/input-contract tests, the renderer's, and the Worker's (`tests/worker/`, on Workers built from the programs in `tests/worker/workers.txt`) |
| `bench/` | Browser state benchmarks (`bench/browser/`, `browser_state.ml`) |
| `outcome-lang.pin`, `tools/` | The `outcome-lang` commit this builds against, and the scripts that fetch it, build and test |

## Building

This repository builds against one commit of `outcome-lang`, named in [`outcome-lang.pin`](outcome-lang.pin): the verified core, the compiler and the artifact format come from there.

```sh
opam install dune zarith sqlite3 digestif js_of_ocaml js_of_ocaml-compiler zarith_stubs_js    # OCaml 5
tools/build.sh      # ol.js, ol-dom.js, olserve.js and ol-cloudflare, in _build/default
tools/test.sh       # builds, and runs the tests (node 22.13 or later)
```

The first run fetches the pinned commit into `./outcome-lang` (`OUTCOME_LANG=DIR` takes it from a clone in `DIR` instead). CI does the same; while `outcome-lang` is private it needs the secret `OUTCOME_LANG_BUILD_KEY`, a deploy key that may read it.

To serve browser clients from `ol run`, point `OL_WEB_DIR` at the built `_build/default/web/`.

## Deploying a program

```sh
_build/default/cloudflare/ol_cloudflare.exe case.ol deploy/ [--cache-gets] [--instances] [--static DIR] [--strict]
cd deploy && npx wrangler deploy
```

It proves the program again each time, whatever proofs its source tree has remembered. What the Worker does, and the settings it reads, are in `outcome-lang`'s `docs/language.md`, "Hosting on Cloudflare".

## Status

Extracted from `outcome-lang@cc5247a`, and developed here since.

## License

MIT — see [LICENSE](LICENSE).
