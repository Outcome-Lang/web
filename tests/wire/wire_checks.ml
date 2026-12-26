(* Ol_wire against the verified core it stands for: the same answer on
   messages of every type, whole, cut, and changed in one byte. *)

module C = Oc_core

let schemas =
  [ ("m", [ C.TStr; C.TInt; C.TBool ]); ("one", [ C.TStr ]); ("none", []); ("flag", [ C.TBool ]); ("num", [ C.TInt ]); ("num", [ C.TStr ]);
    ("list", [ C.TList C.TInt ]); ("request", [ C.TStr ]); ("call_reply", [ C.TInt; C.TInt; C.TStr ]) ]

let schema =
  { C.msgs = schemas; exts = schemas; contract = [];
    jsons = [ ("call_reply", ("call_data", [ (([ C.JKey "a" ] : C.jpath), C.JScalar C.TInt) ])) ] }

(* what a reply's JSON is declared to have: every kind of path and shape *)
let shapes : (C.jpath * C.jshape) list list =
  let k s = C.JKey s in
  [ []; [ ([ k "a" ], C.JScalar C.TInt) ]; [ ([ k "a" ], C.JScalar C.TStr) ]; [ ([ k "a"; k "b" ], C.JScalar C.TBool); ([ k "b" ], C.JScalar C.TInt) ];
    [ ([ k "a"; C.JIdx 1 ], C.JScalar C.TInt) ]; [ ([ k "a"; C.JParse; k "b" ], C.JScalar C.TInt) ]; [ ([ k "a" ], C.JList [ ([], C.TInt) ]) ];
    [ ([ k "a" ], C.JList [ ([ k "a" ], C.TInt); ([ k "b"; C.JParse; C.JIdx 0 ], C.TStr) ]) ]; [ ([], C.JScalar C.TInt) ] ]

let z = Big_int_Z.big_int_of_int
let checked = ref 0

let same what text =
  incr checked;
  if Ol_wire.decode schemas text <> C.decode schemas text then failwith (Printf.sprintf "%s: decode differs on %S" what text);
  List.iter
    (fun ev -> if Ol_wire.expand_event schema ev <> C.expand_event schema ev then failwith (Printf.sprintf "%s: expand_event differs on %S" what text))
    [ C.EvWsMsg (z 7, z 1000, z 3, text); C.EvExtern (z 7, z 1000, text) ]

let same_json body =
  incr checked;
  if Ol_wire.jparse body <> C.jparse body then failwith (Printf.sprintf "jparse differs on %S" body);
  List.iter
    (fun fields ->
      List.iter
        (fun (data, status) ->
          let jsons = [ ("call_reply", (data, fields)) ] and vs = [ C.VInt (z 1); C.VInt (z status); C.VStr body ] in
          if Ol_wire.json_facts jsons "call_reply" (z 7) vs <> C.json_facts jsons "call_reply" (z 7) vs then
            failwith (Printf.sprintf "json_facts differs on %S (%s, %d)" body data status))
        [ ("call_data", 200); ("call_data", 299); ("call_data", 199); ("call_data", 300); ("call_reply", 200); ("request", 200) ])
    shapes

let rec json depth =
  let some n f = String.concat (if Random.bool () then "," else " , ") (List.init (Random.int n) (fun _ -> f ())) in
  match Random.int (if depth = 0 then 6 else 9) with
  | 0 -> string_of_int (Random.int 100 - 50)
  | 1 -> "true"
  | 2 -> List.nth [ "null"; "false"; "1.5"; "2e3"; "-0"; "07"; "\"\\ud83d\\ude00\""; "\"\\ud83d\"" ] (Random.int 8)
  | 3 | 4 -> List.nth [ {|"a"|}; {|"{\"b\":4}"|}; {|"[\"x\",2]"|}; {|"\n\u00e9é"|}; {|"open|} ] (Random.int 5)
  | 5 | 6 -> "[" ^ some 4 (fun () -> json (max 0 (depth - 1))) ^ "]"
  | _ -> "{" ^ some 4 (fun () -> Printf.sprintf {|"%s":%s|} [| "a"; "b"; "c" |].(Random.int 3) (json (max 0 (depth - 1)))) ^ "}"

let () =
  Random.init 26;
  List.iter (same "by hand")
    [ ""; " "; "none"; "none "; " none"; "m"; "one"; "one "; "one 0:"; "one 1:"; "one 00:"; "one 01:a"; "one -1:a"; "one 1:ab"; "one 2:a"; "one  1:a";
      "one 1:a "; "one 9999999999:a"; "one 1a:a"; "num"; "num "; "num -"; "num -0"; "num 0"; "num 00"; "num 07"; "num -7"; "num 7 "; "num +7"; "num 0x7";
      "num 123456789012345678901234567890"; "num 1_0"; "flag t"; "flag f"; "flag x"; "flag"; "flag tt"; "list 1"; "request 1:a"; "nobody 1:a";
      "call_reply 1 200 7:{\"a\":1}"; "call_reply 1 200 7:{\"a\":x}"; "call_reply 1 500 7:{\"a\":1}"; "m 3:a b 5 t"; "m 5:1:a 2 -3 f" ];
  let byte () = "0123456789 :-tfab\n\xc3\xa9\x00".[Random.int 21] in
  let str () = String.init (Random.int 12) (fun _ -> byte ()) in
  let value = function
    | C.TStr -> C.VStr (str ())
    | C.TInt -> C.VInt (Big_int_Z.mult_big_int (z (Random.int 2000 - 1000)) (Big_int_Z.power_int_positive_int 10 (Random.int 25)))
    | C.TBool -> C.VBool (Random.bool ())
    | _ -> C.VNil
  in
  for _ = 1 to 60_000 do
    let name, tys = List.nth schemas (Random.int (List.length schemas)) in
    let text = C.encode name (List.map value tys) in
    same "encoded" text;
    let n = String.length text in
    same "cut" (String.sub text 0 (Random.int (n + 1)));
    let b = Bytes.of_string text in
    Bytes.set b (Random.int n) (byte ());
    same "changed" (Bytes.to_string b);
    same "noise" (name ^ " " ^ str () ^ str ())
  done;
  for _ = 1 to 40_000 do
    let text = Printf.sprintf {|{"a":%s%s}|} (json 3) (if Random.bool () then {|,"b": |} ^ json 2 else "") in
    same_json text;
    same_json (json 3);
    let b = Bytes.of_string text in
    Bytes.set b (Random.int (Bytes.length b)) "{}[]\",: 0a\\".[Random.int 11];
    same_json (Bytes.to_string b)
  done;
  Printf.printf "wire: the same as the verified core on %d messages\n" !checked
