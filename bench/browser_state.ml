(* Emits a browser client (/client.olc and its plan) whose state holds N
   facts, for bench/browser/state.mjs: browser_state.exe DIR N...
   writes DIR/state-N.olc and DIR/state-N.plan. The program reads one state
   row by key per poke, one row of a shared copy (cell) per peek, writes one
   state row per put (a new key at the end of the state, or a new value for
   a key it has), and looks a row up by its value (probe) in a view that
   orders the state by value (byv: its facts must be sorted again).
   OL_BROWSER_SRC names another program (its state relation item(k, v) is
   filled the same way). *)
module C = Oc_core

let source = {|
shared cell(k: int, v: int)
input poke(rid: int, k: int)
input peek(rid: int, k: int)
input probe(rid: int, v: int)
input put(rid: int, k: int, v: int) {
  checked key k.
}
state item(k: int, v: int) { key k. keep. }
view byv(v: int, k: int)
output got(rid: int, v: int)
output seen(rid: int, v: int)
output hit(rid: int, k: int)
got(r, v) :- poke(r, k), item(k, v).
seen(r, v) :- peek(r, k), cell(k, v).
byv(v, k) :- item(k, v).
hit(r, k) :- probe(r, v), byv(v, k).
update item(k, v) :- put(_, k, v), item(k, _).
add item(k, v) :- put(_, k, v), not item(k, _).
|}

let write path text =
  let channel = open_out_bin path in
  Fun.protect ~finally:(fun () -> close_out channel) (fun () -> output_string channel text)

let read path =
  let channel = open_in_bin path in
  Fun.protect ~finally:(fun () -> close_in channel) (fun () -> really_input_string channel (in_channel_length channel))

let () =
  let dir = Sys.argv.(1) in
  let source = match Sys.getenv_opt "OL_BROWSER_SRC" with Some f -> read f | None -> source in
  let p = Elab.compile ~browser:true source in
  let rels role = List.filter_map (fun (name, (info : Elab.rel_info)) ->
    if info.Elab.role = role then Some (name, List.map (fun (_, ty) -> Elab.core_ty ty) (List.tl info.Elab.cols)) else None) p.Elab.rels in
  let shared = List.filter_map (fun (name, (info : Elab.rel_info)) ->
    if name = "cell" then Some (name, List.map (fun (_, ty) -> Elab.core_ty ty) info.Elab.cols) else None) p.Elab.rels in
  for i = 2 to Array.length Sys.argv - 1 do
    let n = int_of_string Sys.argv.(i) in
    (* values k * 7 mod 1000: the view byv orders them otherwise than item *)
    let init = List.init n (fun k -> ("item", [ C.VInt (Z.of_int k); C.VInt (Z.of_int (k * 7 mod 1000)) ])) in
    let artifact = { Olart.prog = p.Elab.prog; init = p.Elab.init @ init; inputs = rels Ast.RInput; shared;
      msgs_in = p.Elab.msgs_in; msgs_out = p.Elab.msgs_out; report = [];
      keys = p.Elab.keys; answers = p.Elab.answers; input_contracts = p.Elab.input_contracts; input_keys = p.Elab.input_keys } in
    let text = Olart.encode artifact in
    write (Filename.concat dir (Printf.sprintf "state-%d.olc" n)) text;
    write (Filename.concat dir (Printf.sprintf "state-%d.plan" n)) (Olart.plan_blob text artifact)
  done
