(* Messages of the wire format (theories/Protocol.v), read in a loop.

   The verified decoder, [Protocol.decode], calls itself once for each byte of
   a text field and of the message's name. Compiled to JavaScript that is the
   end of the stack at some 9 kB, and the message is lost. [decode] here gives
   the same answer for a message of any length.

   It is not trusted to: what it read is accepted only if it has the declared
   types and the verified encoder gives the message back from it, byte for
   byte. By [Protocol.decode_encode] the verified decoder then answers just
   that. (That nothing it would read is refused here is
   [Protocol.encode_decode], and tests/wire on messages of every shape.)

   The JSON in a reply is read by the verified parser, [Json.pv]; what is
   here is what calls it and picks the declared fields from what it read. *)

module C = Oc_core
module Z = Big_int_Z

let decode (schemas : (string * C.ty list) list) (text : string) : (string * C.value list) option =
  let n = String.length text in
  let after_name = Option.value ~default:n (String.index_opt text ' ') in
  let name = String.sub text 0 after_name in
  let rec digits i = if i < n && text.[i] >= '0' && text.[i] <= '9' then digits (i + 1) else i in
  let rec fields i tys acc =
    match tys with
    | [] -> if i = n then Some (List.rev acc) else None
    | _ when i + 1 >= n || text.[i] <> ' ' -> None
    | ty :: rest -> (
        let i = i + 1 in
        match ty with
        | C.TBool -> fields (i + 1) rest (C.VBool (text.[i] = 't') :: acc)
        | C.TInt ->
            let first = if text.[i] = '-' then i + 1 else i in
            let e = digits first in
            if e = first then None else fields e rest (C.VInt (Z.big_int_of_string (String.sub text i (e - i))) :: acc)
        | C.TStr ->
            let e = digits i in
            if e = i || e - i > 9 || e = n || text.[e] <> ':' then None
            else
              let len = int_of_string (String.sub text i (e - i)) in
              if len > n - e - 1 then None else fields (e + 1 + len) rest (C.VStr (String.sub text (e + 1) len) :: acc)
        | _ -> None)
  in
  match C.lookup schemas name with
  | None -> None
  | Some tys -> (
      match fields after_name tys [] with
      | Some vs when C.check_values vs tys && String.equal (C.encode name vs) text -> Some (name, vs)
      | _ -> None)

(* [Json.jparse], but for how it counts the characters it gives the verified
   parser as fuel: the core's [length] calls itself once for each. *)
let jparse text =
  let chars = C.l text in
  match C.pv (List.length chars + 1) chars with
  | Some (j, rest) when C.ws rest = [] -> Some j
  | _ -> None

(* [f] of every element, or nothing *)
let all f l =
  let step acc x = match acc with None -> None | Some vs -> Option.map (fun v -> v :: vs) (f x) in
  Option.map List.rev (List.fold_left step (Some []) l)

(* [Json.jget], [shape_val] and [json_paths], over that [jparse] *)
let rec jget path j =
  match path, j with
  | [], _ -> Some j
  | C.JKey k :: rest, C.JObj kvs -> ( match C.named k kvs with [ (_, j) ] -> jget rest j | _ -> None)
  | C.JIdx i :: rest, C.JArr l -> Option.bind (List.nth_opt l i) (jget rest)
  | C.JParse :: rest, C.JStr s -> Option.bind (jparse s) (jget rest)
  | _ -> None

let shape_val shape j =
  match shape, j with
  | C.JScalar ty, _ -> C.jval ty j
  | C.JList parts, C.JArr l ->
      let part e (path, ty) = Option.bind (jget path e) (C.jval ty) in
      let cons rest v = C.VCons (v, rest) in
      Option.map (fun vs -> List.fold_left cons C.VNil (List.rev vs)) (all (fun e -> Option.map C.tuple_val (all (part e) parts)) l)
  | C.JList _, _ -> None

(* [Platform.json_facts] *)
let json_facts jsons name rid vs : C.db =
  match C.lookup jsons name, C.last2 vs with
  | Some (data, fields), Some ((given, C.VInt status), C.VStr body)
    when (not (C.mem0 data C.platform_names)) && data <> name
         && Z.le_big_int (Z.big_int_of_int 200) status && Z.lt_big_int status (Z.big_int_of_int 300) -> (
      match jparse body with
      | Some (C.JObj _ as j) -> (
          match all (fun (path, shape) -> Option.bind (jget path j) (shape_val shape)) fields with
          | Some found -> [ (data, (C.VInt rid :: given) @ found) ]
          | None -> [])
      | _ -> [])
  | _ -> []

(* [Platform.expand_event], with its messages read by [decode]: a client's
   ([Platform.message_facts]) and a port's ([Platform.ext_facts]). *)
let expand_event (schema : C.schema) (ev : C.event) : C.db =
  let known text schemas = match decode schemas text with Some (name, _) when C.mem0 name C.platform_names -> None | m -> m in
  match ev with
  | C.EvWsMsg (rid, _, conn, text) ->
      let word (i, w) = ("ws_arg", [ C.VInt rid; C.VInt (Z.big_int_of_int i); C.VStr w ]) in
      (("ws_msg", [ C.VInt rid; C.VInt conn; C.VStr text ])
       :: List.map word (C.numbered 0 (C.firstn C.max_words (C.nonempty (C.str_split ' ' text)))))
      @ (match known text schema.C.msgs with Some (name, vs) -> [ (name, C.VInt rid :: C.VInt conn :: vs) ] | None -> [])
  | C.EvExtern (rid, _, text) -> (
      match known text schema.C.exts with
      | Some (name, vs) -> (name, C.VInt rid :: vs) :: json_facts schema.C.jsons name rid vs
      | None -> [])
  | _ -> C.expand_event schema ev
