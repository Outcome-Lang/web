// Files, and pages kept for the next visitor (--cache-gets): who may see what.
extern blobs = "%blobs".
// one whose name says so is refused: its tick fails
input  blob_stored(rid: int, id: str, user: str, name: str, ctype: str, bytes: int, sha256: str) from blobs {
  checked name != "refuse".
}
output blob_send(rid: int, id: str) to blobs
input  request(rid: int, method: str, path: str)
input  segment(rid: int, pos: int, seg: str)
input  form(rid: int, key: str, value: str)
input  header(rid: int, name: str, value: str)
input  random(rid: int, hex: str)
input  time(rid: int, ms: int)
output response(rid: int, status: int, ctype: str, body: str) {
  key rid.
}

state file(id: str, name: str, ctype: str, bytes: int) { key id. keep. }
add file(id, n, ct, b) :- blob_stored(_, id, _, n, ct, b, _).

view page(rid: int, p: str)
page(rid, p) :- request(rid, "GET", p).

response(rid, 200, "text/plain", "for the key's owner") :- page(rid, "/key"), header(rid, "x-api-key", "k1").
response(rid, 401, "text/plain", "no") :- page(rid, "/key"), not header(rid, "x-api-key", "k1").

// what is made of a random value is for one visitor
response(rid, 200, "text/plain", "token " ++ sha256(h)) :- page(rid, "/token"), random(rid, h).
response(rid, 200, "text/plain", "at " ++ show(ms / 1000)) :- page(rid, "/time"), time(rid, ms).

// a page that depends on the state only
state count(n: int) { key (). init (0). keep. always n >= 0. }
update count(n + 1) :- request(_, "POST", "/count"), count(n).
response(rid, 200, "text/plain", "count " ++ show(n)) :- page(rid, "/count"), count(n).
response(rid, 200, "text/plain", "counted") :- request(rid, "POST", "/count").
response(rid, 200, "text/plain", repeat("x", 3000000)) :- page(rid, "/big").

view fetch(rid: int, id: str)
fetch(rid, id) :- request(rid, "GET", p), segment(rid, 0, "file"), segment(rid, 1, id), file(id, _, _, _),
  p != "/key", p != "/token", p != "/time", p != "/count", p != "/big".
blob_send(rid, id) :- fetch(rid, id).
response(rid, 200, "", "") :- fetch(rid, _).
