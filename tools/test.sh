#!/usr/bin/env bash
# Builds everything and runs every test.
#
#   tools/test.sh           both
#   tools/test.sh build     only builds what the tests load, into dist/test
#   tools/test.sh run       only runs them, on what dist/test has
#
# Needs node 22.13 or later (its SQLite stands in for a Durable Object's).
set -euo pipefail
cd "$(dirname "$0")/.."
what=${1:-all}

if [ "$what" != run ]; then
  OL_PLAYGROUND=1 tools/build.sh web/olweb.bc.js web/olserve.bc.js web/ol_dom.js cloudflare/ol_cloudflare.exe \
    tests/browser_load/emit_browser_fixtures.exe outcome-lang/runtime/play/olplay.bc.js \
    @tests/wire/runtest
  b=$PWD/_build/default
  rm -rf dist/test
  mkdir -p dist/test/fixtures dist/test/workers
  cp "$b/web/olweb.bc.js" "$b/web/olserve.bc.js" "$b/outcome-lang/runtime/play/olplay.bc.js" dist/test/
  (cd dist/test/fixtures && "$b/tests/browser_load/emit_browser_fixtures.exe")
  # each Worker the tests run: its name, the program, ol-cloudflare's options
  # (tests/worker/programs/net.ol has a contract the Worker is to refuse)
  export OL_NET_ALLOW_HTTP_SECRETS=processor.internal,plain.example:8080
  while read -r name program options; do
    case $name in ''|'#'*) continue ;; esac
    # shellcheck disable=SC2086
    "$b/cloudflare/ol_cloudflare.exe" "$program" "dist/test/workers/$name" $options > dist/test/workers/log 2>&1 ||
      { cat dist/test/workers/log; exit 1; }
  done < tests/worker/workers.txt
  rm dist/test/workers/log
fi

if [ "$what" != build ]; then
  node --test tests/*.test.mjs tests/*.test.cjs tests/worker/*.test.mjs
  node tests/worker/access.mjs dist/test/workers/casefile
  node tests/worker/net_stream.mjs dist/test/workers/stream
fi
