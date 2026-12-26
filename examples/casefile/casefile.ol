// A case file: the core of an evidence-review tool hosted on Cloudflare.
//
// Files (screenshots, exports, recordings) stay outside OL state in the
// platform's blobs port (R2 on Cloudflare): a browser PUTs to /__blob?name=...
// and OL receives blob_stored. Because the program declares no blob_delete,
// nothing it does can remove a file. Files are served only via blob_send for a
// signed-in viewer (proved below); identity arrives in x-ol-user from
// Cloudflare Access.
//
// Extracted text lines can be sent to a model whose JSON reply proposes
// findings for human review. The egress contract names what may leave, and an
// invariant proves that no line from a sensitive file is ever sent.
//
//   ol-cloudflare examples/casefile/casefile.ol deploy/ --instances

input  request(rid: int, method: str, path: str) {
  answers rid by response(rid) || redirect(rid).
}
input  segment(rid: int, pos: int, seg: str)
input  form(rid: int, key: str, value: str)
input  header(rid: int, name: str, value: str)
output response(rid: int, status: int, ctype: str, body: html) {
  key rid.
}
output redirect(rid: int, location: str)

// Evidence files live outside OL state.
extern blobs = "%blobs".
input  blob_stored(rid: int, id: str, user: str, name: str, ctype: str, bytes: int, sha256: str) from blobs
output blob_send(rid: int, id: str) to blobs

// Classify one line with an external model; the API key stays host-owned.
to net classify(id: int, file: str, text: str)
  post "https://api.example.com/v1/classify"
  header "Authorization" = "Bearer " ++ secret MODEL_KEY
  id from request.rid
  file from form.value[key = "file"]
  text from form.value[key = "text"]
  when blob_stored, form[key = "file"], form[key = "id"], form[key = "n"], form[key = "text"], header[name = "x-ol-user"],
    request[path = "/classify"], request[path = "/mark"], request[path = "/ocr"], blob_stored.id,
    form.value[key = "file"], form.value[key = "id"], form.value[key = "n"], form.value[key = "text"],
    header.value[name = "x-ol-user"], request.method[path = "/classify"], request.method[path = "/mark"],
    request.method[path = "/ocr"], "POST", "x-ol-user"
  reply json(findings: list<(str, int)> from result.findings[] (category, line)).

// ---------- state & identity ----------

view viewer(rid: int, user: str) {
  key rid.
}
viewer(rid, u) :- header(rid, "x-ol-user", u), u != "".

state file(id: str, name: str, ctype: str, bytes: int, sha256: str, added_by: str) {
  key id.
  keep.
}
state sensitive(id: str) {
  key id.
  keep.
}
state ocr_line(file: str, n: int, text: str) {
  key file, n.
  keep.
}
state asked(id: int, file: str, n: int) {
  key id.
  keep.
}
state finding(id: int, file: str, line: int, category: str, status: str, who: str) {
  key id.
  keep.
}

add file(id, name, ct, b, sha, u) :- blob_stored(_, id, u, name, ct, b, sha).

// ---------- actions ----------

// POST /mark: mark a file sensitive.
view mark(rid: int, id: str)
mark(rid, id) :- request(rid, "POST", "/mark"), form(rid, "id", id), viewer(rid, _), file(id: id, ..).
add sensitive(id) :- mark(_, id).
redirect(rid, "/") :- mark(rid, _).

// POST /ocr: record an extracted line of text for a stored file.
view ocr_post(rid: int, file: str, n: int, text: str)
ocr_post(rid, f, n, t) :-
  request(rid, "POST", "/ocr"), viewer(rid, _), form(rid, "file", f),
  form(rid, "n", ns), some(n) = int(ns), form(rid, "text", t), file(id: f, ..).
add ocr_line(f, n, t) :- ocr_post(_, f, n, t).
response(rid, 200, "text/plain", "ok") :- ocr_post(rid, _, _, _).

// POST /classify: send a non-sensitive line to the model.
view sendable(file: str, text: str)
sendable(f, t) :- ocr_line(f, _, t), not sensitive(f).

view ask(rid: int, file: str, n: int, text: str)
ask(rid, f, n, t) :-
  request(rid, "POST", "/classify"), viewer(rid, _), form(rid, "file", f),
  form(rid, "n", ns), some(n) = int(ns), form(rid, "text", t), ocr_line(f, n, t), not sensitive(f).
classify(rid, rid, f, t) :- ask(rid, f, _, t), sendable(f, t).
upsert asked(rid, f, n) :- ask(rid, f, n, _).
response(rid, 200, "text/plain", "asked") :- ask(rid, _, _, _).

// Model replies enumerate proposed findings for human review.
add finding(id * 100 + k, f, n, c, "proposed", "model") :-
  classify_data(_, id, _, _, fs), asked(id, f, _), (k, c, n) in enumerate(fs), k >= 0, k < 100.

// POST /finding/ID/accepted or /finding/ID/rejected
view decide(rid: int, id: int, status: str) {
  key id.
}
decide(rid, id, "accepted") :-
  request(rid, "POST", _), segment(rid, 0, "finding"), segment(rid, 1, ids), some(id) = int(ids),
  segment(rid, 2, "accepted"), viewer(rid, _), finding(id: id, status: "proposed", ..).
decide(rid, id, "rejected") :-
  request(rid, "POST", _), segment(rid, 0, "finding"), segment(rid, 1, ids), some(id) = int(ids),
  segment(rid, 2, "rejected"), viewer(rid, _), finding(id: id, status: "proposed", ..).
update finding(id, f, n, c, s, u) :-
  decide(rid, id, s), viewer(rid, u), finding(id: id, file: f, line: n, category: c, status: "proposed", ..).
redirect(rid, "/") :- decide(rid, _, _).

// GET /file/ID: serve a stored blob only to a signed-in viewer.
view fetch(rid: int, id: str, ctype: str)
fetch(rid, id, ct) :-
  request(rid, "GET", p), p != "/", segment(rid, 0, "file"), segment(rid, 1, id), not segment(rid, 2, _),
  viewer(rid, _), file(id: id, ctype: ct, ..).
blob_send(rid, id) :- fetch(rid, id, _), viewer(rid, _), file(id: id, ..).
response(rid, 200, ct, "") :- fetch(rid, _, ct).

// ---------- proved security properties ----------

always fetch(rid, id, ct)         => viewer(rid, _) && file(id: id, ctype: ct, ..).
always blob_send(rid, id)         => viewer(rid, _) && file(id: id, ..).
always classify(rid, id, f, text) => sendable(f, text).
always decide(rid, id, s)         => viewer(rid, _) && finding(id: id, status: "proposed", ..).

// ---------- page ----------

fn file_row(id: str, name: str, bytes: int, is_sensitive: bool) =
  "<li><a href=\"/file/" ++ text(id) ++ "\">" ++ text(name) ++ "</a> (" ++ text(show(bytes)) ++ " bytes)"
  ++ (if is_sensitive then raw(" <b>sensitive</b>")
      else " <form method=post action=/mark style=display:inline><input type=hidden name=id value=\""
        ++ text(id) ++ "\"><button>mark sensitive</button></form>")
  ++ "</li>".

fn finding_row(id: int, f: str, n: int, c: str, st: str, who: str) =
  "<li>#" ++ text(show(id)) ++ " " ++ text(c) ++ " (file " ++ text(f) ++ ", line " ++ text(show(n))
  ++ "): " ++ text(st) ++ " by " ++ text(who)
  ++ (if st == "proposed" then
        " <form method=post action=\"/finding/" ++ text(show(id)) ++ "/accepted\" style=display:inline><button>accept</button></form>"
        ++ " <form method=post action=\"/finding/" ++ text(show(id)) ++ "/rejected\" style=display:inline><button>reject</button></form>"
      else raw(""))
  ++ "</li>".

type FileRow    = (id: str, body: html).
type FindingRow = (id: int, body: html).

view file_line(rid: int, id: str, body: html)
file_line(rid, id, file_row(id, name, b, true)) :-
  request(rid, "GET", "/"), viewer(rid, _), file(id: id, name: name, bytes: b, ..), sensitive(id).
file_line(rid, id, file_row(id, name, b, false)) :-
  request(rid, "GET", "/"), viewer(rid, _), file(id: id, name: name, bytes: b, ..), not sensitive(id).

view finding_line(rid: int, id: int, body: html)
finding_line(rid, id, finding_row(id, f, n, c, st, who)) :-
  request(rid, "GET", "/"), viewer(rid, _), finding(id, f, n, c, st, who).

view files(rid: int, items: list<FileRow>)
files(rid, collect((id: id, body: body))) :- file_line(rid, id, body).
view findings(rid: int, items: list<FindingRow>)
findings(rid, collect((id: id, body: body))) :- finding_line(rid, id, body).

fn render_files(items: list<FileRow>)       = join(fold items from nil<html> with (x, acc) => x.body :: acc).
fn render_findings(items: list<FindingRow>) = join(fold items from nil<html> with (x, acc) => x.body :: acc).

fn head(user: str) =
  "<!doctype html><meta charset=utf-8><title>case</title><h1>case</h1><p>signed in as " ++ text(user) ++ "</p>"
  ++ "<h2>files</h2><p>upload: <code>curl -T FILE '/__blob?name=FILE'</code></p><ul>".

view files_html(rid: int, body: html)
files_html(rid, render_files(items)) :- request(rid, "GET", "/"), files(rid, items).
files_html(rid, raw(""))             :- request(rid, "GET", "/"), not files(rid, _).

view findings_html(rid: int, body: html)
findings_html(rid, render_findings(items)) :- request(rid, "GET", "/"), findings(rid, items).
findings_html(rid, raw(""))                :- request(rid, "GET", "/"), not findings(rid, _).

view page(rid: int, body: html)
page(rid, head(u) ++ fs ++ "</ul><h2>findings</h2><ul>" ++ gs ++ "</ul>") :-
  request(rid, "GET", "/"), viewer(rid, u), files_html(rid, fs), findings_html(rid, gs).

response(rid, 200, "text/html; charset=utf-8", body) :- page(rid, body).
response(rid, 500, "text/plain", "the page could not be drawn") :-
  request(rid, "GET", "/"), viewer(rid, _), not page(rid, _).

// ---------- fallbacks ----------

response(rid, 403, "text/plain", "sign in through Cloudflare Access") :- request(rid, _, _), not viewer(rid, _).
response(rid, 404, "text/plain", "not found") :-
  request(rid, "GET", p), viewer(rid, _), p != "/", not fetch(rid, _, _).
response(rid, 404, "text/plain", "not found") :-
  request(rid, "POST", _), viewer(rid, _), not mark(rid, _), not ocr_post(rid, _, _, _), not ask(rid, _, _, _), not decide(rid, _, _).
response(rid, 405, "text/plain", "method not allowed") :- request(rid, m, _), viewer(rid, _), m != "GET", m != "POST".
