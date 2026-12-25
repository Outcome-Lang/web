# outcome-lang-web

Browser reactive DOM runtime (`ol-dom.js`, `olweb`), server-in-JS bundle (`olserve`), and Cloudflare Workers + Durable Objects deployment adapter (`worker.js`, `cloudflare.ml`) extracted from [`outcome-lang`](https://github.com/outcome-lang/outcome-lang) at commit `cc5247a`.

*(The interactive documentation playground `runtime/play/` remains in core [`outcome-lang`](https://github.com/outcome-lang/outcome-lang).)*

## Layout

| Path | Contents |
| --- | --- |
| `web/` | `ol-dom.js` reactive DOM renderer, `olweb.ml` browser `js_of_ocaml` target, `olserve.ml` JS server core |
| `cloudflare/` | Cloudflare Worker + Durable Object host (`worker.js`), `cloudflare.ml` bundler, and Worker integration tests (`access_test.mjs`, `net_stream_test.mjs`) |
| `examples/todo_live/` | Live WebSocket server + browser reactive client example |
| `examples/casefile/` | Cloudflare Workers + R2 blobs + Access example |
| `tests/` | Browser loader/key/input-contract JS test suite (`*.test.mjs`) and fixture emitter (`browser_load/`) |
| `bench/` | Browser state benchmarks (`bench/browser/`, `browser_state.ml`) |

## Status

Extracted cleanly from `outcome-lang@cc5247a`. Build `web/olweb.bc.js`, `web/olserve.bc.js`, and `web/ol_dom.js` against `outcome-lang` (`oc_core`, `olart`, `olcrypto`) with `js_of_ocaml`; point `OL_WEB_DIR` at the built `web/` directory if serving browser clients from `ol run`.

## License

MIT — see [LICENSE](LICENSE).
