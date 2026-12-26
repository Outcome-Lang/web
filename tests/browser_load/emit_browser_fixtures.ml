module C = Oc_core

let write path text =
  let channel = open_out_bin path in
  Fun.protect ~finally:(fun () -> close_out channel) (fun () -> output_string channel text)

let emit ?(checked = false) name source =
  let p = Elab.compile ~browser:true source in
  (* All application keys are proved. The loader must enforce the input
     contracts without relying on a checked outcome or the OLPlay API. *)
  assert (checked || p.Elab.keys = []);
  let inputs = List.filter_map (fun (name, (info : Elab.rel_info)) ->
    if info.Elab.role = Ast.RInput then
      Some (name, List.map (fun (_, ty) -> Elab.core_ty ty) (List.tl info.Elab.cols))
    else None) p.Elab.rels in
  let artifact = { Olart.prog = p.Elab.prog; init = p.Elab.init; inputs; shared = [];
    msgs_in = p.Elab.msgs_in; msgs_out = p.Elab.msgs_out; report = [];
    keys = p.Elab.keys; answers = p.Elab.answers; input_contracts = p.Elab.input_contracts; input_keys = p.Elab.input_keys } in
  List.iter (fun key -> assert (List.mem key (Olart.browser_input_keys artifact @ artifact.Olart.input_keys))) p.Elab.core_spec.cs_input_keys;
  let text = Olart.encode artifact in
  assert (Olart.decode text = artifact);
  write (name ^ ".olc") text;
  write (name ^ ".plan") (Olart.plan_blob text artifact)

let () =
  emit "counter" {|
state count(n: int) { key (). init (0). keep. always n >= 0. }
update count(n + 1) :- click(_, "up", _), count(n).
update count(n - 1) :- click(_, "down", _), count(n), n > 0.
page { <h1>{with count(n)}{show(n)}{/with}</h1> }
|};
  emit "form" {|
input submitted(rid: int, kind: str, key: int)
input field(rid: int, name: str, value: str)
state saved(a: str, b: str) { key (). keep. }
upsert saved(a, b) :- submitted(_, "save", 0), field(_, "a", a), field(_, "b", b).
|};
  emit "messages" {|
from server arrived(value: int).
state received(value: int) { key (). init (0). keep. }
upsert received(value) :- arrived(_, value).
|};
  emit "words" {|
from server said(text: str).
state last(text: str) { key (). keep. }
upsert last(text) :- said(_, text).
|};
  emit ~checked:true "checked" {|
input num(rid:int, n:int) { checked n > 0 && n < 100. }
state accepted(n:int) { key n. keep. }
add accepted(n) :- num(_, n).
|};
  emit ~checked:true "checked_messages" {|
from server arrived(value:int).
checked arrived(value) => value > 0 && value < 100.
state accepted(n:int) { key n. keep. }
add accepted(n) :- arrived(_, n).
|};
  emit "ranges" {|
input num(rid:int, n:int) { checked key rid. checked n >= 1 && n <= 99. }
input instruction(rid:int, instr:str) { checked key rid. }
output out(rid:int, n:int) { key rid. always n >= 0 && n <= 100. }
out(r,n+1) :- num(r,n), instruction(r,i), i == "+".
out(r,n-1) :- num(r,n), instruction(r,i), i == "-".
|};
  let server = Elab.compile {|
input request(rid:int, method:str, path:str) { checked method == "GET". }
input form(rid:int, name:str, value:str) { checked key (). checked name != "bad". }
from client arrived(value:int).
checked arrived(value) => value >= 1 && value <= 99.
state accepted(path:str) { key path. keep. }
add accepted(path) :- request(_,_,path).
add accepted(show(n)) :- arrived(_,_,n).
output response(rid:int, status:int, ctype:str, body:str)
response(r,200,"text/plain",password_hash(path,"salt")) :- request(r,_,path).
|} in
  write "contracts.ols" (Olart.encode_server (Olc.Server.server_artifact server))
