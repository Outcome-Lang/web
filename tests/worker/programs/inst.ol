// Counts its clock ticks, and removes one file each time it starts: the
// file's key says which instance the object took itself for.
extern blobs = "%blobs".
input  blob_stored(rid: int, id: str, user: str, name: str, ctype: str, bytes: int, sha256: str) from blobs
output blob_delete(rid: int, id: str) to blobs
input  boot(rid: int)
input  clock(rid: int)
input  request(rid: int, method: str, path: str)
output response(rid: int, status: int, ctype: str, body: str) {
  key rid.
}
state ticks(n: int) { key (). keep. init (0). }
upsert ticks(n + 1) :- clock(_), ticks(n).
blob_delete(rid, "scratch") :- boot(rid).
response(rid, 200, "text/plain", "ticks " ++ show(n)) :- request(rid, _, _), ticks(n).
