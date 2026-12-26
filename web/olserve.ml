(* olserve.js: the verified core as a server, for hosts other than ol run.

   `ol-cloudflare` compiles and proves a program and writes it as a
   compiled server program (Olart.server). A host (cloudflare/worker.js's
   Durable Object) loads it here and hands over each event; this runs the
   tick as ol run does (runtime/src/server.ml): the input facts from the raw
   event (Platform.inputs_of, with the JSON data of [to net] replies decoded
   by the verified decoder), the incremental tick on a carried state
   (GirServer.gst_tick: [tick] on the current state), the outcomes still
   checked on every tick (keys, answers, limits), the reply to a request
   (with the headers the program adds), the messages to connections (typed,
   ws_send, and the changes to shared relations: Carried.share_step), and the
   facts for the platform's ports ([to net] requests, and blob commands).
   It returns what changed in the state, for the host to store before it
   sends anything. It does no I/O.

     const ol = OLServer.load(text)          // a compiled server program
     ol.initial()                            // a new store's facts (as text): the program's init facts
     ol.restore(facts, lastRid)              // the stored facts (as text); throws if they break the program
     ol.http(now, method, target, ctype, body, headers, random)
                                             // -> result, with .status .headers .body, and .why for a 500 (for the log)
     ol.open(now)                            // a connection opens -> result, with .conn
     ol.message(now, conn, text), ol.close(now, conn)
     ol.clock(now), ol.boot(now), ol.extern(now, text)
     ol.maxFields(n)                         // at most n form fields, headers and cookies in a request (2000)
     ol.headersRead()                        // the headers the rules read, ["*"] for any
     ol.rollback()                           // the last event's state change could not be stored: it did not happen
     ol.declared(name), ol.nets(), ol.ports(), ol.report(), ol.lastRid(), ol.stateRelations()

   A result is { ok, error, rid, sends: [[conn, text]], ports: [[port, name, text]],
   dels: [fact], adds: [fact] }, facts as text (Olart's s-expressions).

   Tick ids count up from where the stored state left off (a new state's
   first id is the clock, in milliseconds, past 2^31), and OCaml ints are 32
   bits in JavaScript: ids and connection numbers are kept as big integers
   here, and cross to JavaScript as doubles (exact up to 2^53). The time of
   an event (time(rid, ms)) is the host's clock, given with each event. *)

open Js_of_ocaml
module C = Oc_core
module Z = Big_int_Z

let fuel = 100_000

let fail msg =
  Js.Js_error.raise_ (Js.Js_error.of_error (Js.Unsafe.new_obj Js.error_constr [| Js.Unsafe.inject (Js.string msg) |]))

let fact_text f = Olart.to_string (Olart.fact_sx f)
let text_fact s = Olart.sx_fact (Olart.of_string s)
let js_num (x : Z.big_int) = Js.Unsafe.inject (Js.number_of_float (Z.float_of_big_int x))
let of_num (x : Js.Unsafe.any) = Z.big_int_of_string (Printf.sprintf "%.0f" (Float.round (Js.float_of_number (Js.Unsafe.coerce x))))
let jstrs l = Js.Unsafe.inject (Js.array (Array.of_list (List.map (fun s -> Js.Unsafe.inject (Js.string s)) l)))
let header_safe v = not (String.exists (fun c -> Char.code c < 32 || Char.code c = 127) v)

(* [response_header(rid, name, value)]: a token name and a one-line value,
   not one the platform sets itself (Server.program_header) *)
let platform_headers =
  [ "content-length"; "content-type"; "connection"; "transfer-encoding"; "location"; "upgrade";
    "x-content-type-options"; "content-encoding"; "x-dns-prefetch-control" ]

let program_header name value : (string * string, string) result =
  let n = String.lowercase_ascii name in
  let token c =
    match c with
    | 'a' .. 'z' | 'A' .. 'Z' | '0' .. '9' | '-' | '!' | '#' | '$' | '%' | '&' | '\'' | '*' | '+' | '.' | '^' | '_' | '`' | '|' | '~' -> true
    | _ -> false
  in
  if name = "" || not (String.for_all token name) then Error (Printf.sprintf "%S is not a header name" name)
  else if not (header_safe value) then Error (Printf.sprintf "the value of header %s is one line" name)
  else if List.mem n platform_headers then Error (Printf.sprintf "the platform sets %s itself" name)
  else Ok (name, value)

(* A request as the core gets it, or the status and text to refuse it with
   (Server.admit_event): each field, header and cookie becomes a fact, so they
   are counted before any is made. *)
let max_head = 65536

let admit ~max_fields meth target ctype body headers : (string, int * string) result =
  let parts sep s = if s = "" then 0 else String.fold_left (fun n c -> if c = sep then n + 1 else n) 1 s in
  (* a media type is the same in any case, and the core looks for the form
     type in lower case; its parameters keep theirs *)
  let ctype =
    let i = Option.value ~default:(String.length ctype) (String.index_opt ctype ';') in
    String.lowercase_ascii (String.sub ctype 0 i) ^ String.sub ctype i (String.length ctype - i)
  in
  let query =
    match String.index_opt target '?' with
    | Some i -> parts '&' (String.sub target (i + 1) (String.length target - i - 1))
    | None -> 0
  in
  let form = if String.starts_with ~prefix:"application/x-www-form-urlencoded" ctype then parts '&' body else 0 in
  let cookies = List.fold_left (fun n (k, v) -> if k = "cookie" then n + parts ';' v else n) 0 headers in
  let head = List.fold_left (fun n (k, v) -> n + String.length k + String.length v + 4) (String.length meth + String.length target) headers in
  let refuse status what = Error (status, Printf.sprintf "the request has more than %d %s\n" max_fields what) in
  if head > max_head then Error (431, "the request's head is too large\n")
  else if query + form > max_fields then refuse 413 "form fields"
  else if List.compare_length_with headers max_fields > 0 then refuse 431 "headers"
  else if cookies > max_fields then refuse 431 "cookies"
  else Ok ctype

type run = { out : C.db; dels : C.db; adds : C.db; sends : (Z.big_int * string) list; ports : (string * string * string) list }

let make (a : Olart.server) =
  let prog = a.Olart.sprog in
  let decl n = List.find_opt (fun (d : C.reldecl) -> d.C.rname = n) prog.C.decls in
  let declared n = decl n <> None in
  let role n = Option.map (fun (d : C.reldecl) -> d.C.rrole) (decl n) in
  let is_state n = role n = Some C.State in
  let schema = { C.msgs = a.Olart.smsgs_in; exts = a.Olart.sexts; contract = a.Olart.scontracts; jsons = a.Olart.sjsons } in
  (* the carried state (Server.Cur): the viewer relations of scoped shares
     and the state keys it keeps *)
  let viewers = List.map Olart.intern (List.sort_uniq compare (List.map (fun (_, (v, _)) -> v) a.Olart.sscopes)) in
  let state_keys = List.filter_map (fun (r, ks) -> if is_state r then Some (Olart.intern r, ks) else None) a.Olart.skeys in
  let new_cur db = C.gst_new_with true fuel prog viewers state_keys db None in
  let cur = ref (new_cur (C.add_facts a.Olart.sinit [])) in
  let before = ref !cur in (* the state before the last tick, for [rollback] *)
  let db_of () = C.cst_db !cur.C.gs_c in
  let last_rid = ref Z.zero_big_int in
  let max_fields = ref 2000 in
  (* open connections, by id: whether they have had their snapshot of the shared state *)
  let conns : (string, Z.big_int * bool ref) Hashtbl.t = Hashtbl.create 16 in
  (* a request, and what closes its streamed reply (NAME_stop) *)
  let net_names =
    List.concat_map
      (fun (n : Olart.net) -> n.Olart.nname :: (if n.Olart.nstream = "" then [] else [ n.Olart.nname ^ "_stop" ]))
      a.Olart.snets
  in
  (* ids count up from the stored state's last one (Server.next_rid); a new
     state starts at the clock in milliseconds, past any id init facts use *)
  let next_rid now =
    let r = if Z.sign_big_int !last_rid = 0 then now else Z.succ_big_int !last_rid in
    last_rid := r;
    r
  in
  let mine rid out = List.filter (fun ((_, vs) : C.fact) -> match vs with C.VInt x :: _ -> Z.eq_big_int x rid | _ -> false) out in
  (* the outcomes still checked on every tick (Server.violations_gen): keys
     and answers of state relations from the step ([Carried.key_step],
     [Carried.answers_rows]), of other relations on the tick's facts of them
     (inputs, outputs; views computed again with [tick_d]), and limits *)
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
        a.Olart.skeys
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
                  else Some (fact_text f ^ " is not answered"))
                srcs
          | _ -> [ Printf.sprintf "answers %s: %s" src lost ])
        a.Olart.sanswers
    in
    let cap_errs =
      List.filter_map
        (fun (r, n) ->
          let k = List.length (C.cst_rows sp.C.sp_new (Olart.intern r)) in
          if k <= n then None else Some (Printf.sprintf "limit %s %d: the state would hold %d %s facts" r n k r))
        a.Olart.scaps
    in
    key_errs @ answer_errs @ cap_errs
  in
  let open_rels, scoped_rels = List.partition (fun (r, _) -> not (List.mem_assoc r a.Olart.sscopes)) a.Olart.sshares in
  let open_rs = List.map (fun (r, _) -> Olart.intern r) open_rels in
  let scoped_rs =
    List.map (fun (r, _) -> let v, i = List.assoc r a.Olart.sscopes in ((Olart.intern r, Olart.intern v), i)) scoped_rels
  in
  (* one event: its tick, and what follows from it *)
  let run ev rid : (run, string) result =
    before := !cur;
    (* [Platform.inputs_of], its messages read by [Ol_wire]; the input
       contracts are checked before the ports' (Olart.event_input_error) *)
    let given =
      List.filter (C.input_ok prog.C.decls)
        (("tick", [ C.VInt (C.ev_rid ev) ]) :: ("time", [ C.VInt (C.ev_rid ev); C.VInt (C.ev_time ev) ]) :: Ol_wire.expand_event schema ev)
    in
    match Olart.input_error a.Olart.sinput_contracts a.Olart.sinput_keys given with
    | Some error -> Error ("tick refused: " ^ error)
    | None ->
    let inputs = List.map (fun (r, vs) -> (Olart.intern r, vs)) (List.filter (C.contract_ok schema.C.contract) given) in
    match C.gst_tick !cur true inputs with
    | None -> Error "tick did not reach a fixpoint within the fuel bound"
    | Some (gs, out) -> (
        let sp = gs.C.gp_step in
        match violations inputs sp out with
        | _ :: _ as errs -> Error ("Outcome violated, so this tick was rolled back:\n\n" ^ String.concat "\n" errs ^ "\n")
        | [] ->
            cur := gs.C.gp_new;
            let to_conn c text = if Hashtbl.mem conns (Z.string_of_big_int c) then [ (c, text) ] else [] in
            (* messages of this tick, then the shared relations' changes to synced connections *)
            let messages =
              List.concat_map
                (fun ((r, vs) : C.fact) ->
                  match (r, vs) with
                  | "ws_send", [ _; C.VInt c; C.VStr text ] -> to_conn c text
                  | name, _ :: C.VInt c :: fields when List.mem_assoc name a.Olart.smsgs_out -> to_conn c (C.encode name fields)
                  | _ -> [])
                (mine rid out)
            in
            let synced = Hashtbl.fold (fun _ (c, s) acc -> if !s then c :: acc else acc) conns [] in
            let shared =
              if synced = [] || (sp.C.sp_dels = [] && sp.C.sp_adds = []) then []
              else
                let opens, per = C.share_step open_rs scoped_rs synced sp in
                List.concat_map (fun c -> List.map (fun t -> (c, t)) opens) synced
                @ List.concat_map (fun (c, ts) -> List.map (fun t -> (c, t)) ts) per
            in
            (* the facts for ports: [to net] requests ("%net"), and the others' *)
            let ports =
              List.filter_map
                (fun ((r, vs) : C.fact) ->
                  match vs with
                  | _ :: fields when List.mem r net_names -> Some ("%net", r, C.encode r fields)
                  | _ :: fields -> (
                      match List.assoc_opt r a.Olart.sports_out with
                      | Some port -> Some (port, r, C.encode r fields)
                      | None -> None)
                  | _ -> None)
                out
            in
            Ok { out; dels = sp.C.sp_dels; adds = sp.C.sp_adds; sends = messages @ shared; ports })
  in
  let result ?(extra = []) rid res =
    let base ok error sends ports dels adds =
      [ ("ok", Js.Unsafe.inject (Js.bool ok)); ("error", Js.Unsafe.inject (Js.string error)); ("rid", js_num rid);
        ("sends", Js.Unsafe.inject (Js.array (Array.of_list (List.map (fun (c, t) -> Js.Unsafe.inject (Js.array [| js_num c; Js.Unsafe.inject (Js.string t) |])) sends))));
        ("ports", Js.Unsafe.inject (Js.array (Array.of_list (List.map (fun (p, n, t) -> jstrs [ p; n; t ]) ports))));
        ("dels", jstrs (List.map fact_text dels)); ("adds", jstrs (List.map fact_text adds)) ]
    in
    let fields =
      match res with
      | Error e -> base false e [] [] [] []
      | Ok r -> base true "" r.sends r.ports r.dels r.adds
    in
    Js.Unsafe.obj (Array.of_list (fields @ extra))
  in
  let event_of f now = let rid = next_rid now in (rid, run (f rid) rid) in
  (* The reply to a request (Server.respond_why): one response or redirect of
     this tick, with the headers the program adds; or why there is none, which
     names the program's outcomes and facts, so it is for the operator. *)
  let reply rid res : (int * (string * string) list * string, string) result =
    match res with
    | Error msg -> Error msg
    | Ok r -> (
        let mine = mine rid r.out in
        let responses =
          List.filter_map
            (fun ((r, vs) : C.fact) ->
              match (r, vs) with
              | "response", [ _; C.VInt _; C.VStr ct; C.VStr _ ] when not (header_safe ct) ->
                  Some (Error "a content type is one line\n")
              | "redirect", [ _; C.VStr loc ] when not (header_safe loc) ->
                  Some (Error "a redirect's location is one line\n")
              | "response", [ _; C.VInt s; C.VStr _; C.VStr _ ] when Z.lt_big_int s (Z.big_int_of_int 200) || Z.gt_big_int s (Z.big_int_of_int 599) ->
                  Some (Error "a response's status is 200 to 599\n")
              | "response", [ _; C.VInt s; C.VStr ct; C.VStr b ] -> Some (Ok (Z.int_of_big_int s, [ ("Content-Type", ct) ], b))
              | "redirect", [ _; C.VStr loc ] -> Some (Ok (303, [ ("Location", loc) ], ""))
              | _ -> None)
            mine
        in
        let extra, bad =
          List.fold_left
            (fun (ok, bad) ((r, vs) : C.fact) ->
              match (r, vs) with
              | "response_header", [ _; C.VStr n; C.VStr v ] -> (
                  match program_header n v with Ok h -> (ok @ [ h ], bad) | Error why -> (ok, bad @ [ why ]))
              | _ -> (ok, bad))
            ([], []) mine
        in
        match responses with
        | _ when bad <> [] -> Error (String.concat "\n" bad ^ "\n")
        | [ Ok (s, hs, b) ] -> Ok (s, hs @ extra, b)
        | [ Error why ] -> Error why
        | [] -> Error "the program produced no response for this request\n"
        | _ -> Error ("the program produced several responses for this request:\n" ^ String.concat "\n" (List.map fact_text mine) ^ "\n"))
  in
  (* why: the reason for a 500, for the log (Server.respond_public) *)
  let with_reply ?(why = "") rid res (status, headers, text) =
    result rid res
      ~extra:
        [ ("why", Js.Unsafe.inject (Js.string why)); ("status", Js.Unsafe.inject (Js.number_of_float (float_of_int status)));
          ("headers", Js.Unsafe.inject (Js.array (Array.of_list (List.map (fun (k, v) -> jstrs [ k; v ]) headers))));
          ("body", Js.Unsafe.inject (Js.string text)) ]
  in
  let http now meth target ctype body headers random =
    let now = of_num now and meth = Js.to_string meth and target = Js.to_string target in
    let ctype = Js.to_string ctype and body = Js.to_string body and random = Js.to_string random in
    let headers =
      Array.to_list (Js.to_array (Js.Unsafe.coerce headers))
      |> List.map (fun kv ->
             let kv = Js.to_array (Js.Unsafe.coerce kv) in
             (String.lowercase_ascii (Js.to_string (Js.Unsafe.coerce kv.(0))), Js.to_string (Js.Unsafe.coerce kv.(1))))
    in
    let rid = next_rid now in
    let plain = [ ("Content-Type", "text/plain; charset=utf-8") ] in
    match admit ~max_fields:!max_fields meth target ctype body headers with
    | Error (status, why) -> with_reply rid (Error why) (status, plain, why)
    | Ok ctype ->
    let ev = C.EvHttp (rid, now, meth, target, ctype, body, headers, random) in
    (* a program only gets UTF-8 text (Platform.text_ok): a request whose
       path, fields or headers are not is answered here, without a tick *)
    if List.exists (fun (_, vs) -> not (List.for_all C.text_ok vs)) (C.expand_event schema ev) then
      with_reply rid (Error "the request's text is not UTF-8\n")
        (400, plain, "the request's text is not UTF-8\n")
    else
      let res = run ev rid in
      match reply rid res with
      | Ok r -> with_reply rid res r
      | Error why ->
          with_reply ~why rid res
            (500, plain, Printf.sprintf "the request failed (request %s in the server's log)\n" (Z.string_of_big_int rid))
  in
  (* The headers whose values the program's rules can read, in lower case; "*"
     is any of them (a rule that does not name the one it reads). *)
  let headers_read () =
    let rules = List.concat prog.C.strata @ prog.C.next_rules in
    let read = function
      | C.LPos ("header", args) | C.LNeg ("header", args) -> (
          match args with [ _; C.PConst (C.VStr n); _ ] -> Some (String.lowercase_ascii n) | _ -> Some "*")
      | C.LPos ("cookie", _) | C.LNeg ("cookie", _) -> Some "cookie"
      | _ -> None
    in
    List.sort_uniq compare (List.concat_map (fun (r : C.rule) -> List.filter_map read r.C.body) rules)
  in
  (* A connection is named by the id of the tick that opens it; once that
     tick is done it gets every shared fact (its view of scoped ones:
     [Carried.snap_step]), then each later tick's changes. *)
  let open_ now =
    let now = of_num now in
    let c = next_rid now in
    let key = Z.string_of_big_int c in
    let synced = ref false in
    Hashtbl.replace conns key (c, synced);
    let res = run (C.EvWsOpen (c, now, c)) c in
    let res =
      match res with
      | Ok r ->
          let snapshot =
            List.concat_map
              (fun (rel, _) ->
                let sc = match List.assoc_opt rel a.Olart.sscopes with Some (v, i) -> Some (Olart.intern v, i) | None -> None in
                List.map (fun t -> (c, t)) (C.snap_step !cur.C.gs_c (Olart.intern rel) sc c))
              a.Olart.sshares
          in
          synced := true;
          Ok { r with sends = r.sends @ snapshot }
      | Error _ as e -> e
    in
    result c res ~extra:[ ("conn", js_num c) ]
  in
  let message now conn text =
    let c = of_num conn and text = Js.to_string text in
    let rid, res = event_of (fun rid -> C.EvWsMsg (rid, of_num now, c, text)) (of_num now) in
    result rid res
  in
  let close now conn =
    let c = of_num conn in
    Hashtbl.remove conns (Z.string_of_big_int c);
    let rid, res = event_of (fun rid -> C.EvWsClose (rid, of_num now, c)) (of_num now) in
    result rid res
  in
  let simple f now = let rid, res = event_of (fun rid -> f rid (of_num now)) (of_num now) in result rid res in
  (* the stored state: checked against the program before it is used (it may
     have been written by an earlier version), as ol run does *)
  let restore (facts : Js.js_string Js.t Js.js_array Js.t) last =
    let db = List.map (fun s -> text_fact (Js.to_string s)) (Array.to_list (Js.to_array facts)) in
    let bad = List.filter (fun f -> not (C.db_okb prog.C.decls [ f ] && C.inv_check a.Olart.sprops db [ f ])) db in
    if bad <> [] then fail ("the stored state breaks this program's properties (or types), e.g. " ^ fact_text (List.hd bad));
    List.iter (fun (r, ks) -> if not (C.key_check db r ks) then fail ("the stored state breaks key " ^ r)) a.Olart.sstate_keys;
    cur := new_cur (C.add_facts db []);
    before := !cur;
    last_rid := of_num last;
    jstrs (List.map fact_text (db_of ()))
  in
  let jstr s = Js.to_string (Json.output (Js.string s)) in
  let nets_json () =
    let value = function
      | C.VStr s -> jstr s
      (* as text: a JSON reader in JavaScript rounds a number past 2^53 *)
      | C.VInt z -> Printf.sprintf "{\"int\":\"%s\"}" (Z.string_of_big_int z)
      | C.VBool b -> string_of_bool b
      | _ -> "null"
    in
    "{"
    ^ String.concat ","
        (List.map
           (fun (n : Olart.net) ->
             Printf.sprintf "%s:{\"method\":%s,\"url\":%s,\"headers\":[%s],\"fixed\":[%s],\"fields\":[%s],\"body\":%s,\"blob\":%s,\"stream\":%s}" (jstr n.Olart.nname)
               (jstr n.Olart.nmethod) (jstr n.Olart.nurl)
               (String.concat ","
                  (List.map
                     (fun (h, parts) ->
                       Printf.sprintf "[%s,[%s]]" (jstr h)
                         (String.concat "," (List.map (fun (sec, t) -> Printf.sprintf "[%s,%s]" (jstr (if sec then "secret" else "text")) (jstr t)) parts)))
                     n.Olart.nheaders))
               (String.concat "," (List.map (fun (f, v) -> Printf.sprintf "[%s,%s]" (jstr f) (value v)) n.Olart.nfixed))
               (String.concat "," (List.map jstr n.Olart.nfields))
               (if n.Olart.nbody = "" then "null" else jstr n.Olart.nbody)
               (if n.Olart.nblob = "" then "null" else jstr n.Olart.nblob)
               (if n.Olart.nstream = "" then "null" else jstr n.Olart.nstream))
           a.Olart.snets)
    ^ "}"
  in
  (* the ports other than the net port, with the relations each receives and sends *)
  let ports_json () =
    let names = List.sort_uniq compare (List.map snd a.Olart.sports_out @ List.map snd a.Olart.sports_in) in
    "{"
    ^ String.concat ","
        (List.map
           (fun p ->
             Printf.sprintf "%s:{\"out\":[%s],\"in\":[%s]}" (jstr p)
               (String.concat "," (List.filter_map (fun (r, q) -> if q = p then Some (jstr r) else None) a.Olart.sports_out))
               (String.concat "," (List.filter_map (fun (r, q) -> if q = p then Some (jstr r) else None) a.Olart.sports_in)))
           (List.filter (fun p -> p <> "%net") names))
    ^ "}"
  in
  let fn1 f = Js.Unsafe.inject (Js.wrap_callback f) in
  Js.Unsafe.obj
    [| ("restore", fn1 restore);
       ("initial", fn1 (fun () -> jstrs (List.map fact_text (C.add_facts a.Olart.sinit []))));
       ("http", fn1 http);
       ("open", fn1 open_);
       ("message", fn1 message);
       ("close", fn1 close);
       ("clock", fn1 (simple (fun rid now -> C.EvClock (rid, now))));
       ("boot", fn1 (simple (fun rid now -> C.EvBoot (rid, now))));
       ("extern", fn1 (fun now text -> simple (fun rid now -> C.EvExtern (rid, now, Js.to_string text)) now));
       ("rollback", fn1 (fun () -> cur := !before));
       ("maxFields", fn1 (fun n -> max_fields := Z.int_of_big_int (of_num n)));
       ("headersRead", fn1 (fun () -> jstrs (headers_read ())));
       ("declared", fn1 (fun n -> Js.bool (declared (Js.to_string n))));
       ("lastRid", fn1 (fun () -> js_num !last_rid));
       ("stateRelations",
         fn1 (fun () ->
             jstrs
               (List.filter_map
                  (fun (d : C.reldecl) -> if d.C.rrole = C.State then Some (Olart.to_string (Olart.decl_sx d)) else None)
                  prog.C.decls)));
       ("nets", fn1 (fun () -> Js.string (nets_json ())));
       ("ports", fn1 (fun () -> Js.string (ports_json ())));
       ("report", fn1 (fun () -> jstrs a.Olart.sreport)) |]

(* The host's PBKDF2, if it gives one by the time a program is loaded
   (globalThis.OL_HOST_CRYPTO.pbkdf2(password, salt, count) -> hex, the
   strings as bytes, one per character): the Workers runtime's node:crypto
   takes milliseconds where digestif's OCaml, compiled to JavaScript, takes
   seconds. *)
let use_host_crypto () =
  let host = Js.Unsafe.get Js.Unsafe.global "OL_HOST_CRYPTO" in
  if Js.Optdef.test host && Js.Opt.test host then
    let f = Js.Unsafe.get host "pbkdf2" in
    if Js.Optdef.test f then
      Olcrypto.pbkdf2_host :=
        Some
          (fun pw salt count ->
            Js.to_string
              (Js.Unsafe.fun_call f
                 [| Js.Unsafe.inject (Js.bytestring pw); Js.Unsafe.inject (Js.bytestring salt);
                    Js.Unsafe.inject (Js.number_of_float (float_of_int count)) |]))

let load (text : Js.js_string Js.t) =
  use_host_crypto ();
  match Olart.decode_server (Js.to_string text) with
  | a -> make a
  | exception Olart.Bad msg -> fail ("not a compiled server program: " ^ msg)

let () = Js.export "OLServer" (Js.Unsafe.obj [| ("load", Js.Unsafe.inject (Js.wrap_callback load)) |])
