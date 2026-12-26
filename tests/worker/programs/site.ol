// A page, forms and connections, for the Worker's own part of each: what it
// refuses, what it lets a program see, and what it adds to a reply.
extern access = "%access".
input  ws_user(rid: int, conn: int, user: str) from access
input  request(rid: int, method: str, path: str)
input  segment(rid: int, pos: int, seg: str)
input  form(rid: int, key: str, value: str)
input  header(rid: int, name: str, value: str)
input  cookie(rid: int, name: str, value: str)
input  ws_open(rid: int, conn: int)
input  ws_msg(rid: int, conn: int, text: str)
output response(rid: int, status: int, ctype: str, body: str) {
  key rid.
}
output redirect(rid: int, location: str)
output response_header(rid: int, name: str, value: str)

// what a request to /seen brought, for the test to read in the storage
state seen(rid: int, kind: str, name: str, value: str) { key rid, kind, name. keep. }
add seen(rid, "header", n, v) :- request(rid, _, "/seen"), header(rid, n, v).
add seen(rid, "cookie", n, v) :- request(rid, _, "/seen"), cookie(rid, n, v).
response(rid, 200, "text/plain", "seen") :- request(rid, _, "/seen").

state opened(conn: int) { key conn. keep. }
add opened(c) :- ws_open(_, c).

state who(conn: int, user: str) { key conn. keep. }
add who(c, u) :- ws_user(_, c, u).

state msg(id: int, text: str) { key id. keep. }
add msg(rid, t) :- request(rid, "POST", "/say"), form(rid, "t", t).
add msg(rid, t) :- ws_msg(rid, _, t), not request(rid, "POST", "/say").
redirect(rid, "/") :- request(rid, "POST", "/say").
response(rid, 200, "text/plain", "changed") :- request(rid, m, "/say"), m != "POST".

response(rid, 200, "text/html; charset=utf-8", "<p>home</p>") :- request(rid, "GET", "/").

// a policy of its own
response_header(rid, "Content-Security-Policy", "default-src 'none'") :- request(rid, _, "/csp").
response(rid, 200, "text/html; charset=utf-8", "<p>strict</p>") :- request(rid, _, "/csp").

// a header the platform sets, and a reply made twice
response_header(rid, "Content-Length", "3") :- request(rid, _, "/framing").
response(rid, 200, "text/plain", "x") :- request(rid, _, "/framing").

view wanted(rid: int, status: int)
wanted(rid, s) :-
  request(rid, _, p), segment(rid, 0, "status"), segment(rid, 1, t), some(s) = int(t),
  p != "/", p != "/seen", p != "/say", p != "/csp", p != "/framing", p != "/broken".
response(rid, s, "text/plain", "body") :- wanted(rid, s).

// an outcome that fails names another visitor's data
state note(id: int, owner: str, text: str) { key id. keep. init (1, "alice", "alice's private note"). checked answers id by read_by(id). }
view read_by(id: int)
read_by(id) :- note(id, _, _), not request(_, _, "/broken").
response(rid, 200, "text/plain", "ok") :- request(rid, _, "/broken").
