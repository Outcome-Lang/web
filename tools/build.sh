#!/usr/bin/env bash
# Builds this repository against the pinned outcome-lang.
#
#   tools/build.sh              ol.js, ol-dom.js, olserve.js and ol-cloudflare
#   tools/build.sh TARGET...    those dune targets
#
# Needs OCaml 5 with dune, zarith, sqlite3, digestif, js_of_ocaml,
# js_of_ocaml-compiler and zarith_stubs_js (opam). OUTCOME_LANG=DIR takes
# outcome-lang from a clone in DIR instead of fetching it.
set -euo pipefail
cd "$(dirname "$0")/.."
tools/outcome-lang.sh
dune=(dune)
command -v dune >/dev/null || dune=(opam exec -- dune)
if [ $# = 0 ]; then
  set -- web/olweb.bc.js web/olserve.bc.js web/ol_dom.js cloudflare/ol_cloudflare.exe
fi
exec "${dune[@]}" build "$@"
