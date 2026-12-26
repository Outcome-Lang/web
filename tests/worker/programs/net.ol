// Requests of every shape a contract has, each made by a POST to its name
// with n and t, and what came back of each.
input  request(rid: int, method: str, path: str)
input  form(rid: int, key: str, value: str)
input  ws_msg(rid: int, conn: int, text: str)
output response(rid: int, status: int, ctype: str, body: str) {
  key rid.
}

to net pay(id: int, amount: int, acct = 9007199254740993)
  post "https://pay.example/v1/pay"
  header "Authorization" = "Bearer " ++ secret PAY_KEY
  id from request.rid
  amount from form.value[key = "n"]
  when request[path = "/pay"], request.method[path = "/pay"], form[key = "n"], form.value[key = "n"], "POST".

to net say(id: int, amount: int, words: str)
  post "https://say.example/"
  body "{\"n\":{{amount}},\"words\":[{{words}}]}"
  id from request.rid
  amount from form.value[key = "n"]
  words from form.value[key = "t"]
  when request[path = "/say"], request.method[path = "/say"], form[key = "n"], form[key = "t"], form.value[key = "n"], "POST"
  reply json(text: str).

to net look(id: int, amount: int, words: str)
  get "https://look.example/?v=1"
  id from request.rid
  amount from form.value[key = "n"]
  words from form.value[key = "t"]
  when request[path = "/look"], request.method[path = "/look"], form[key = "n"], form[key = "t"], form.value[key = "n"], "POST".

// a name that a binding answers (PROCESSOR), and one on the network
to net inner(id: int, amount: int)
  post "http://processor.internal/run"
  header "X-Key" = secret PAY_KEY
  id from request.rid
  amount from form.value[key = "n"]
  when request[path = "/inner"], request.method[path = "/inner"], form[key = "n"], form.value[key = "n"], "POST".

to net plain(id: int, amount: int)
  post "http://plain.example:8080/run"
  header "X-Key" = secret PAY_KEY
  id from request.rid
  amount from form.value[key = "n"]
  when request[path = "/plain"], request.method[path = "/plain"], form[key = "n"], form.value[key = "n"], "POST".

to net feed(id: int, amount: int)
  post "https://feed.example/"
  header "X-Key" = secret PAY_KEY
  id from request.rid
  amount from form.value[key = "n"]
  when request[path = "/feed"], request.method[path = "/feed"], form[key = "n"], form.value[key = "n"], "POST"
  reply stream lines.

pay(rid, rid, n) :- request(rid, "POST", "/pay"), form(rid, "n", t), some(n) = int(t).
say(rid, rid, n, w) :- request(rid, "POST", "/say"), form(rid, "n", t), some(n) = int(t), form(rid, "t", w).
look(rid, rid, n, w) :- request(rid, "POST", "/look"), form(rid, "n", t), some(n) = int(t), form(rid, "t", w).
inner(rid, rid, n) :- request(rid, "POST", "/inner"), form(rid, "n", t), some(n) = int(t).
plain(rid, rid, n) :- request(rid, "POST", "/plain"), form(rid, "n", t), some(n) = int(t).
feed(rid, rid, n) :- request(rid, "POST", "/feed"), form(rid, "n", t), some(n) = int(t).
response(rid, 200, "text/plain", show(rid)) :- request(rid, _, _).

state got(rid: int, name: str, status: int, body: str) { key rid, name. keep. }
add got(rid, "pay", s, b) :- pay_reply(rid, _, _, s, b).
add got(rid, "say", s, b) :- say_reply(rid, _, _, _, s, b).
add got(rid, "say data", 0, x) :- say_data(rid, _, _, _, x).
add got(rid, "look", s, b) :- look_reply(rid, _, _, _, s, b).
add got(rid, "inner", s, b) :- inner_reply(rid, _, _, s, b).
add got(rid, "plain", s, b) :- plain_reply(rid, _, _, s, b).
add got(rid, "feed", s, b) :- feed_reply(rid, _, _, s, b).
add got(rid, "piece", s, b) :- feed_chunk(rid, _, _, _, s, b).
add got(rid, "ws", c, t) :- ws_msg(rid, c, t).
