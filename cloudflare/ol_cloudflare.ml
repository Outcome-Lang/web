(* ol-cloudflare FILE OUT [options]: checks and proves FILE (and the client it
   serves) with the pinned outcome-lang, and writes it to OUT as a Cloudflare
   Worker (cloudflare.ml).

   What is deployed is proved now: proofs remembered beside the program
   (.ol-cache) are not read, since they come with the source. *)

let usage () =
  prerr_string
    "ol-cloudflare FILE OUT [--cache-gets] [--instances] [--static DIR] [--strict]\n\n\
    \  --cache-gets  keep the replies to GETs that change nothing, until the state changes\n\
    \  --instances   one Durable Object per instance, at /i/NAME/\n\
    \  --static DIR  serve the files under DIR at their paths (names that begin with a dot are left out)\n\
    \  --strict      refuse a program with outcomes that are checked at run time instead of proved\n\n\
     ol.js, ol-dom.js and olserve.js are found beside this program's build, or in OL_WEB_DIR.\n";
  exit 2

let compile ~strict file =
  Proofcache.start ~fresh:true file;
  match Elab.with_mem_limit (fun () -> Elab.compile ~file (Cloudflare.read file)) with
  | p ->
      List.iter (fun (q, msg) -> Printf.eprintf "%s: warning: %s\n%!" (Ast.where file q) (Ast.readable msg)) (List.rev !Ast.warnings);
      Proofcache.finish ();
      Printf.printf "%s: %d relations, %d rules; verified checker accepted\n" file (List.length p.Elab.rels) p.Elab.nrules;
      let unproved = List.length p.Elab.keys + List.length p.Elab.answers in
      let left =
        (if unproved > 0 then [ Printf.sprintf "%d outcome(s) are not proved, but checked on every tick" unproved ] else []) @ p.Elab.div_report
      in
      List.iter (fun l -> Printf.eprintf "%s: %s%s\n%!" file (if strict then "--strict: " else "warning: ") l) left;
      if strict && left <> [] then exit 1;
      p
  | exception Ast.Error (p, msg) ->
      Printf.eprintf "%s: %s\n" (Ast.where file p) (Ast.readable msg);
      exit 1
  | exception (Elab.Out_of_memory_limit | Out_of_memory) ->
      Printf.eprintf "%s: checking it needed more than %d MB (OL_CHECK_MB allows more)\n" file !Elab.check_mb;
      exit 1

(* the client program a server serves, checked to agree with it on every message *)
let client_of ~strict file (p : Elab.program) =
  Option.map
    (fun (f, pos) ->
      let path = Filename.concat (Filename.dirname file) f in
      if not (Sys.file_exists path) then begin
        Printf.eprintf "%s:%s: no client program at %s\n" file (Ast.show_pos pos) path;
        exit 1
      end;
      let c = compile ~strict path in
      match Elab.check_pair p c with
      | [], _ -> c
      | errs, _ ->
          Printf.eprintf "%s:%s: the server and its client do not fit together:\n" file (Ast.show_pos pos);
          List.iter (fun e -> Printf.eprintf "  %s\n" e) errs;
          exit 1)
    p.Elab.client_file

let () =
  let cache_gets = ref false and instances = ref false and strict = ref false and static = ref None in
  let rec go names = function
    | "--cache-gets" :: r -> cache_gets := true; go names r
    | "--instances" :: r -> instances := true; go names r
    | "--strict" :: r -> strict := true; go names r
    | "--static" :: d :: r -> static := Some d; go names r
    | a :: _ when String.starts_with ~prefix:"-" a -> usage ()
    | a :: r -> go (a :: names) r
    | [] -> List.rev names
  in
  match go [] (List.tl (Array.to_list Sys.argv)) with
  | [ file; out ] when Sys.file_exists file ->
      let p = compile ~strict:!strict file in
      let client = client_of ~strict:!strict file p in
      Cloudflare.build ~file ~out ~cache_gets:!cache_gets ~instances:!instances ~static:!static p client
  | [ file; _ ] -> Printf.eprintf "%s: no such file\n" file; exit 1
  | _ -> usage ()
