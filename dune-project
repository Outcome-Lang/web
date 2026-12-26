(lang dune 3.17)

(name outcome-lang-web)

(package
 (name outcome-lang-web)
 (synopsis "Outcome Lang in the browser and on Cloudflare Workers (ol.js, olserve.js, ol-cloudflare)")
 (allow_empty)
 (depends
  (ocaml (>= 5.0))
  (dune (>= 3.17))
  zarith
  sqlite3
  digestif
  js_of_ocaml
  js_of_ocaml-compiler
  zarith_stubs_js))

; the pinned outcome-lang's own (its libraries; ./outcome-lang)
(package
 (name outcome-lang)
 (synopsis "The pinned outcome-lang, built from its copy in this tree")
 (allow_empty))
