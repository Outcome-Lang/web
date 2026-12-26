(* ol.js: the verified core in the browser, to run a client program.

   `ol` compiles a served client program and proves its properties when it
   checks or starts the server; the page fetches the result (/client.olc, see
   runtime/artifact/olart.ml) and runs it here on the same extracted Rocq code
   the server runs (tick, message codec, replicas), compiled to JavaScript by
   js_of_ocaml. There is no parser, compiler or checker in here: nothing is
   proved again on page load.

     const prog = OL.load(text)            // a compiled client (/client.olc)
     prog.report()                         // what was proved, as text lines
     prog.tick({ dig: [[x, y, z]] })       // one tick; returns { out, send }
     prog.receive(text, inputs)            // a message from the server, as one tick (inputs optional)
     prog.state("known")                   // the rows of a state relation
     prog.reset()                          // a new connection: forget the copies
     prog.inputs()                         // the names of the program's inputs

   A client's copies of shared server state ([shared cell(...)]) are kept
   here as sets of facts by Replica.apply_set (the rows Replica.apply_text
   keeps, in log n steps a message): [receive] applies [+cell ...] /
   [-cell ...] messages and returns them as { synced: { cell: { add, del } } }
   without a tick; every tick sees the copy as the input relation [cell].

   Rows leave out the tick id (the first column of every input and output,
   except the page's node, text and attr facts, which have none).
   `send` holds the encoded messages the tick sends to the server, in the
   verified wire format. A client that draws its page with node facts is
   driven by ol-dom.js instead of hand-written page code. *)

open Js_of_ocaml
module C = Oc_core

let fuel = 100_000

(* the page's facts, which have no tick id *)
let page_rels = [ "node"; "text"; "attr" ]

let fail msg =
  Js.Js_error.raise_
    (Js.Js_error.of_error (Js.Unsafe.new_obj Js.error_constr [| Js.Unsafe.inject (Js.string msg) |]))

(* Integers are exact in the core (Zarith, here zarith_stubs_js) and cross to
   JavaScript exactly: as a number when it is a safe integer (|n| < 2^53),
   and as a BigInt otherwise. *)
let safe = Z.of_string "9007199254740991"

let to_js (v : C.value) : Js.Unsafe.any =
  match v with
  | C.VInt z when Z.leq (Z.abs z) safe -> Js.Unsafe.inject (Js.number_of_float (Z.to_float z))
  | C.VInt z -> Js.Unsafe.fun_call (Js.Unsafe.pure_js_expr "BigInt") [| Js.Unsafe.inject (Js.string (Z.to_string z)) |]
  | C.VStr s -> Js.Unsafe.inject (Js.string s)
  | C.VBool b -> Js.Unsafe.inject (Js.bool b)
  | _ -> Js.Unsafe.inject (Js.string "(a structured value)")

(* ... and back: a BigInt, a decimal string, or a number that is a safe
   integer; anything else (1.5, 2^60 as a double, NaN) is refused rather than
   rounded to some other integer *)
let of_js (t : C.ty) (x : Js.Unsafe.any) : C.value =
  match t with
  | C.TInt -> (
      match Js.to_string (Js.typeof x) with
      | "bigint" -> C.VInt (Z.of_string (Js.to_string (Js.Unsafe.meth_call x "toString" [||])))
      | "string" -> (
          match Z.of_string (Js.to_string (Js.Unsafe.coerce x)) with
          | z -> C.VInt z
          | exception _ -> fail "an int from JavaScript must be an integer")
      | _ ->
          let f = Js.float_of_number (Js.Unsafe.coerce x) in
          if Float.is_integer f && Float.abs f <= 9007199254740991. then C.VInt (Z.of_float f)
          else fail "an int from JavaScript must be a safe integer (|n| < 2^53), a BigInt or a decimal string")
  | C.TStr -> C.VStr (Js.to_string (Js.Unsafe.coerce x))
  | C.TBool -> C.VBool (Js.to_bool (Js.Unsafe.coerce x))
  | _ -> fail "only int, str and bool values can come from JavaScript"

let rows_to_js (rows : C.value list list) : Js.Unsafe.any =
  Js.Unsafe.inject
    (Js.array (Array.of_list (List.map (fun vs -> Js.array (Array.of_list (List.map to_js vs))) rows)))

(* [first_rid]: ticks are numbered from the one after it (the playground
   starts past the small ids [init] facts use, as the server's clock does) *)
let make ?(first_rid = 0) ?(input_keys = []) ?plan (a : Olart.t) =
  let prog = a.Olart.prog in
  (* Every browser entry point enforces the host guarantees used by proofs,
     including OL.load from text or plans and the instances made by fresh().
     The playground may supply further keys (for example, shared copies). *)
  let input_keys = List.sort_uniq compare (Olart.browser_input_keys a @ input_keys) in
  let role r = List.find_map (fun (d : C.reldecl) -> if d.C.rname = r then Some d.C.rrole else None) prog.C.decls in
  let is_state r = role r = Some C.State in
  (* the carried state (GirServer.gst, as the server keeps it): the compiled
     plans and their indexes, ticked incrementally; the checked keys of
     state relations ride along in it. With the plans the compiler shipped
     (client.plan), it is assembled as gst_new_with assembles it, without
     building them again. *)
  let state_keys = List.filter_map (fun (r, ks) -> if is_state r then Some (Olart.intern r, ks) else None) a.Olart.keys in
  let s0 = C.add_facts a.Olart.init [] in
  let cur0 =
      (match plan with
       | Some (p : Olart.plan) ->
           let cp = Olart.cplan_of_ip p.Olart.p_iplan in
           let ic = C.icplan_of cp in
           let ist =
             { C.ist_cplan = cp; ist_icp = ic; ist_fuel = fuel; ist_wf = p.Olart.p_wf; ist_ids = true;
               ist_sbudget = (if C.secondary_wanted ic || C.rec_wanted ic then 65536 else 0); ist_secondary = []; ist_rec = [];
               ist_topk = C.tk_init ic;
               ist_store = lazy (C.Rows s0); ist_c = C.CNone0;
               ist_aconf = C.aconf_of ic (16 * 65536); ist_agg = C.acache_empty }
           in
           { C.gs_c = { C.cs_ist = ist; cs_viewers = []; cs_vs = C.views_of [] s0; cs_keys = state_keys; cs_kok = C.keys_of state_keys s0 };
             gs_mode = None; gs_tabs = None }
       | None -> C.gst_new_with true fuel prog [] state_keys s0 None)
  in
  (* an instance of the program: its state from the initial one, and its own
     copies of the server's state; prog.fresh() is another, for another
     instance's page (the plans are shared, so it costs nothing to make) *)
  let rec instance first_rid =
  let cur = ref cur0 in
  let state_db () = C.cst_db !cur.C.gs_c in
  let rid = ref first_rid in
  (* the copies of shared server state: each a set of its relation's facts
     (Replica.apply_set_spec: the rows apply_text keeps), and all their facts,
     strictly sorted (Replica.set_rows), listed again only after a change *)
  let copies = List.map (fun (r, ts) -> (Olart.intern r, ts, ref C.FactSet.empty)) a.Olart.shared in
  let copied = ref (Some []) in
  let copy_facts () =
    match !copied with
    | Some fs -> fs
    | None ->
        let fs = List.fold_left (fun acc (_, _, s) -> fst (C.merge0 (C.FactSet.elements !s) acc)) [] copies in
        copied := Some fs;
        fs
  in
  (* The input checks read the page's facts only, unless a contract or key
     names a copied relation: then (never, for a compiled client) the copies'
     facts are checked too. Either way the same as checking all of them. *)
  let checks_copies =
    List.exists
      (fun (r, _) ->
        List.mem_assoc r a.Olart.input_contracts || List.mem_assoc r a.Olart.input_keys || List.mem_assoc r input_keys)
      a.Olart.shared
  in
  (* The [checked] outcomes, as the server checks them (Server.violations_gen,
     olserve.ml): keys and answers of state relations from the step
     ([Carried.key_step], [Carried.answers_rows]), of other relations on
     the tick's facts of them (inputs, outputs; views computed again with
     [tick_d], only when a check needs them). Programs whose outcomes are
     all proved (the usual case) need none of this. *)
  let violations inputs (sp : C.cstep) out =
    let derived =
      lazy (match C.tick_d fuel prog (C.cst_db sp.C.sp_old) inputs with Some (d, _) -> Some d | None -> None)
    in
    let tick_db name =
      match role name with Some C.Input -> Some inputs | Some C.Output -> Some out | _ -> Lazy.force derived
    in
    let lost = "the tick's facts could not be computed again to check it" in
    let key_errs =
      List.filter_map
        (fun (name, ks) ->
          let ok =
            if is_state name then Some (C.key_step sp (Olart.intern name) ks)
            else Option.map (fun d -> C.key_check d name ks) (tick_db name)
          in
          match ok with
          | None -> Some (Printf.sprintf "key %s: %s" name lost)
          | Some true -> None
          | Some false -> Some (match Olart.checked_input_error name with Some e -> e | None -> Printf.sprintf "key %s does not hold: two facts share a key" name))
        a.Olart.keys
    in
    let answer_errs =
      List.concat_map
        (fun (src, k, targets) ->
          let srcs = if is_state src then Some (C.cst_rows sp.C.sp_new (Olart.intern src)) else tick_db src in
          let targets = List.map (fun (t, kt) -> (t, kt, if is_state t then Some [] else tick_db t)) targets in
          match srcs with
          | Some srcs when List.for_all (fun (_, _, d) -> d <> None) targets ->
              List.filter_map
                (fun ((r, _) as f) ->
                  if r <> src then None
                  else if
                    List.exists
                      (fun (t, kt, d) ->
                        if is_state t then C.answers_rows sp.C.sp_new [ f ] src [ k ] t [ kt ]
                        else match d with Some d -> C.answers_check [ f ] d src [ k ] t [ kt ] | None -> false)
                      targets
                  then None
                  else Some (src ^ " fact is not answered"))
                srcs
          | _ -> [ Printf.sprintf "answers %s: %s" src lost ])
        a.Olart.answers
    in
    key_errs @ answer_errs
  in
  (* one tick of the verified core on the given facts (GirServer.gst_tick:
     [tick] on the current state, computed incrementally); a tick that
     breaks a [checked] outcome is refused (an exception naming it), and
     the state stays as it was *)
  let run (page : C.db) : Js.Unsafe.any =
    (* with the copies' facts: merged into the page's, sorted, so the tick
       does not sort the copies again (a tick's inputs are a set: the same
       tick as for [page @ copies]) *)
    let facts = match copy_facts () with [] -> page | copy -> C.add_facts page copy in
    let checked = if checks_copies then facts else page in
    (match Olart.input_error a.Olart.input_contracts a.Olart.input_keys checked with
     | Some error -> fail ("tick refused: " ^ error) | None -> ());
    (* Direct tick/receive calls can bypass the DOM event bridge. Validate
       their input keys before evaluation, state changes, or outbound effects. *)
    List.iter
      (fun (name, ks) ->
        if not (C.key_check checked name ks) then
          fail (if ks = [] then Printf.sprintf "tick refused: %s allows at most one fact per tick" name
                else Printf.sprintf "tick refused: two %s facts share an input key" name))
      input_keys;
    match C.gst_tick !cur true facts with
    | None -> fail "tick did not reach a fixpoint within the fuel bound"
    | Some (gs, out) ->
        let sp = gs.C.gp_step in
        (match violations facts sp out with
         | [] -> ()
         | errs -> fail ("tick refused (a checked outcome failed, as the server would refuse it): " ^ String.concat "; " errs));
        let changed = sp.C.sp_adds <> [] || sp.C.sp_dels <> [] in
        cur := gs.C.gp_new;
        let by_rel = Hashtbl.create 8 in
        let sends = ref [] in
        List.iter
          (fun ((r, vs) : C.fact) ->
            let vs = if List.mem r page_rels then vs else match vs with _ :: rest -> rest | [] -> [] in
            if List.mem_assoc r a.Olart.msgs_out then sends := C.encode r vs :: !sends;
            Hashtbl.replace by_rel r (vs :: (try Hashtbl.find by_rel r with Not_found -> [])))
          out;
        let out_obj = Js.Unsafe.obj [||] in
        Hashtbl.iter (fun r rows -> Js.Unsafe.set out_obj (Js.string r) (rows_to_js (List.rev rows))) by_rel;
        Js.Unsafe.obj
          [| ("out", Js.Unsafe.inject out_obj);
             ("send", Js.Unsafe.inject (Js.array (Array.of_list (List.rev_map Js.string !sends))));
             (* the program's own state changed: what it shows next tick may differ *)
             ("changed", Js.Unsafe.inject (Js.bool changed)) |]
  in
  let next_rid () = incr rid; C.VInt (Z.of_int !rid) in
  let inputs_of r (given : Js.Unsafe.any) =
      List.concat_map
        (fun (name, tys) ->
          let rows : Js.Unsafe.any Js.Optdef.t = Js.Unsafe.get given (Js.string name) in
          match Js.Optdef.to_option rows with
          | None -> []
          | Some rows ->
              let rows = Js.to_array (Js.Unsafe.coerce rows) in
              Array.to_list
                (Array.map
                   (fun row ->
                     let row = Array.to_list (Js.to_array (Js.Unsafe.coerce row)) in
                     if List.length row <> List.length tys then
                       fail (Printf.sprintf "%s takes %d values per row" name (List.length tys));
                     (Olart.intern name, r :: List.map2 of_js tys row))
                   rows))
        a.Olart.inputs
  in
  (* every tick has one id: tick(rid), if the program reads it *)
  let tick_fact r = if List.mem_assoc "tick" a.Olart.inputs then [ (Olart.intern "tick", [ r ]) ] else [] in
  let tick (given : Js.Unsafe.any) =
    let r = next_rid () in
    run (tick_fact r @ inputs_of r given)
  in
  let synced r sign vs =
    let entry = Js.Unsafe.obj [| (sign, rows_to_js [ vs ]) |] in
    Js.Unsafe.obj
      [| ("out", Js.Unsafe.inject (Js.Unsafe.obj [||]));
         ("send", Js.Unsafe.inject (Js.array [||]));
         ("synced", Js.Unsafe.inject (Js.Unsafe.obj [| (r, Js.Unsafe.inject entry) |])) |]
  in
  let receive (text : Js.js_string Js.t) (given : Js.Unsafe.any Js.Optdef.t) =
    let text = Js.to_string text in
    let sync =
      List.find_map
        (fun (r, ts, s) ->
          match Ol_wire.decode [ (C.add_name r, ts); (C.del_name r, ts) ] text with
          | Some (n, vs) ->
              (* [Replica.apply_set], on the message as it was just read *)
              s := (if n = C.add_name r then C.FactSet.add else C.FactSet.remove) (r, vs) !s;
              copied := None;
              Some (synced r (if n = C.add_name r then "add" else "del") vs)
          | None -> None)
        copies
    in
    match sync with
    | Some result -> result
    | None -> (
        let r = next_rid () in
        (* the page's inputs of this moment (its clock, storage) come along *)
        let env = tick_fact r @ (match Js.Optdef.to_option given with Some g -> inputs_of r g | None -> []) in
        match Ol_wire.decode a.Olart.msgs_in text with
        | Some (name, vs) -> run ((Olart.intern name, r :: vs) :: env)
        | None -> run env)
  in
  let reset () = List.iter (fun (_, _, s) -> s := C.FactSet.empty) copies; copied := Some [] in
  let state_of (name : Js.js_string Js.t) =
    let name = Js.to_string name in
    match List.find_opt (fun (r, _, _) -> r = name) copies with
    | Some (_, _, s) -> rows_to_js (List.map snd (C.FactSet.elements !s))
    | None ->
        rows_to_js
          (List.filter_map
             (fun ((r, vs) : C.fact) -> if r = name then Some vs else None)
             (state_db ()))
  in
  Js.Unsafe.obj
    [| ("tick", Js.Unsafe.inject (Js.wrap_callback tick));
       (* by its arguments: a callback of two parameters called with one
          (prog.receive(text)) would return its partial application *)
       ("receive",
         Js.Unsafe.inject
           (Js.Unsafe.callback_with_arguments (fun args ->
                receive (Js.Unsafe.coerce (Js.Unsafe.get args 0)) (Js.Unsafe.get args 1))));
       ("state", Js.Unsafe.inject (Js.wrap_callback state_of));
       ("reset", Js.Unsafe.inject (Js.wrap_callback reset));
       ("inputs",
         Js.Unsafe.inject
           (Js.wrap_callback (fun () ->
                Js.array (Array.of_list (List.map (fun (n, _) -> Js.string n) a.Olart.inputs)))));
       ("report",
         Js.Unsafe.inject
           (Js.wrap_callback (fun () -> Js.array (Array.of_list (List.map Js.string a.Olart.report)))));
       ("fresh", Js.Unsafe.inject (Js.wrap_callback (fun () -> instance !rid))) |]
  in
  instance first_rid

(* OL.load(text) builds the program's plans from client.olc's text;
   OL.load(text, hash, bytes), with client.plan's first line and the bytes of
   the rest, uses the plans the compiler shipped when they are this text's;
   OL.load(undefined, hash, bytes) loads from the plan alone (it holds the
   program), and fails when it cannot be read *)
let load (text : Js.Unsafe.any Js.Optdef.t) (hash : Js.Unsafe.any Js.Optdef.t) (bytes : Js.Unsafe.any Js.Optdef.t) =
  let text = Option.map (fun t -> Js.to_string (Js.Unsafe.coerce t)) (Js.Optdef.to_option text) in
  let plan =
    match (Js.Optdef.to_option hash, Js.Optdef.to_option bytes) with
    | Some h, Some b -> (
        match
          try Olart.plan_read ?olc:text (Js.to_string (Js.Unsafe.coerce h)) (Typed_array.String.of_uint8Array (Js.Unsafe.coerce b))
          with e -> Error ("it could not be read: " ^ Printexc.to_string e)
        with
        | Ok p -> Some p
        | Error why ->
            ignore (Js.Unsafe.fun_call (Js.Unsafe.js_expr "console.warn") [| Js.Unsafe.inject (Js.string ("client.plan ignored, the plans are built here: " ^ why)) |]);
            None)
    | _ -> None
  in
  match (plan, text) with
  | Some p, _ -> make ~plan:p p.Olart.p_art
  | None, Some text -> (
      match Olart.decode text with
      | a -> make a
      | exception Olart.Bad msg -> fail ("not a compiled client program: " ^ msg))
  | None, None -> fail "client.plan could not be read and there is no client.olc text"

let () =
  Js.export "OL"
    (Js.Unsafe.obj
       [| ("load",
           Js.Unsafe.inject
             (Js.Unsafe.callback_with_arguments (fun args ->
                  load (Js.Unsafe.get args 0) (Js.Unsafe.get args 1) (Js.Unsafe.get args 2)))) |])
