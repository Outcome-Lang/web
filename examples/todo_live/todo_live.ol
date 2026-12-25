// A todo list whose page is drawn by a client program, written as outcomes.
//
// The server keeps the todos and shares them: every open page holds an exact
// copy (theories/Replica.v) and tells the server what the user did with typed
// messages. todo_live_client.ol draws the page from its copy as node facts;
// ol-dom.js only makes the DOM match them. Two open pages see each other's
// changes at once.

serve client "todo_live_client.ol".

input  request(rid: int, method: str, path: str) {
  answers rid by response(rid).
}
output response(rid: int, status: int, ctype: str, body: str) {
  key rid.
}

// ---------- the protocol ----------

from client add(title: str).
from client toggle(id: int).
from client remove(id: int).
from client clear_done().

// ---------- state ----------

state todo(id: int, title: str, done: bool) {
  share.
  key id.
  keep.
  prefer delete.
  always title != "" && len(title) <= 200.
  init (1, "Draw the page from node facts", true).
  init (2, "Prove what the page lets a user do", false).
}

// ---------- changes ----------

// All rules read the old state. keep carries untouched ids; deletion wins
// if a synthetic tick contains both a toggle and a removal of the same id.
on add(rid, _, title) {
  add todo(rid, title, false) :- title != "", len(title) <= 200.
}
on toggle(_, _, id) {
  update todo(id, title, !done) :- todo(id, title, done).
}
on remove(_, _, id) {
  delete todo(id: id, ..).
}
on clear_done(_, _) {
  delete todo(id: id, ..) :- todo(id: id, done: true, ..).
}

// ---------- the page's shell: the client program draws the rest ----------

response(rid, 200, "text/html; charset=utf-8", shell()) :- request(rid, "GET", "/").
response(rid, 404, "text/plain; charset=utf-8", "not found") :- request(rid, "GET", p), p != "/".
response(rid, 405, "text/plain; charset=utf-8", "method not allowed") :- request(rid, m, _), m != "GET".

fn shell() =
  "<!doctype html><html lang=\"en\"><head><meta charset=\"utf-8\">"
  ++ "<meta name=\"viewport\" content=\"width=device-width, initial-scale=1\">"
  ++ "<title>todo · drawn from facts</title><style>" ++ css() ++ "</style></head>"
  ++ "<body><div id=\"app\"></div><script src=\"/ol.js\"></script><script src=\"/ol-dom.js\"></script></body></html>".

fn css() = "
:root{--bg:#f6f5f1;--card:#fff;--ink:#1d1d1b;--muted:#8a877f;--line:#e7e4dc;--accent:#2f6f4f}
@media (prefers-color-scheme:dark){:root{--bg:#141413;--card:#1e1e1c;--ink:#ecebe6;--muted:#8d8a82;--line:#2c2b28;--accent:#7cc39b}}
*{box-sizing:border-box}
body{margin:0;background:var(--bg);color:var(--ink);font:16px/1.5 ui-sans-serif,system-ui,-apple-system,sans-serif}
main{max-width:560px;margin:8vh auto;padding:0 16px}
h1{font:600 44px/1 ui-serif,Georgia,serif;letter-spacing:-.02em;margin:0}
.sub{color:var(--muted);margin:.5em 0 1.6em;font-size:14px}
.add{display:flex;gap:8px;margin-bottom:16px}
.add input{flex:1;min-width:0;font:inherit;padding:12px 14px;border:1px solid var(--line);border-radius:10px;background:var(--card);color:var(--ink)}
.add input:focus{outline:2px solid var(--accent);outline-offset:-1px}
.add button{font:inherit;font-weight:600;padding:0 18px;border:0;border-radius:10px;background:var(--ink);color:var(--bg);cursor:pointer}
ul{list-style:none;margin:0;padding:0;background:var(--card);border:1px solid var(--line);border-radius:12px;overflow:hidden}
ul:empty{display:none}
li{display:flex;align-items:center;gap:12px;padding:10px 14px;border-top:1px solid var(--line)}
li:first-child{border-top:0}
.title{flex:1;overflow-wrap:anywhere}
.done .title{color:var(--muted);text-decoration:line-through}
.check{width:22px;height:22px;border-radius:50%;border:1.5px solid var(--muted);background:none;color:var(--accent);font-size:13px;cursor:pointer;padding:0;line-height:1}
.done .check{border-color:var(--accent)}
.del{border:0;background:none;color:var(--muted);font-size:20px;line-height:1;cursor:pointer;padding:0 2px}
@media (hover:hover){.del{opacity:0;transition:opacity .15s}li:hover .del,.del:focus{opacity:1}}
footer{display:flex;justify-content:space-between;align-items:center;color:var(--muted);font-size:14px;margin-top:12px;padding:0 4px}
.link{border:0;background:none;color:var(--muted);font:inherit;cursor:pointer;text-decoration:underline;padding:0}
".
