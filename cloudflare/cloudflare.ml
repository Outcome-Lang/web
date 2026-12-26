(* ol-cloudflare FILE OUT: a program, compiled and proved here, as a
   Cloudflare Worker with one Durable Object (worker.js).
   OUT gets:

     worker.js     the Worker and the Durable Object (OLProgram)
     olserve.js    the verified core as a server (web/olserve.ml)
     ol-files.js   the compiled server program, the static files (ol.js,
                   ol-dom.js, the compiled client, its widgets) and settings
     wrangler.toml written only if OUT has none: the Durable Object, its
                   SQLite storage, the cron trigger for clock(rid)

   and `npx wrangler deploy` in OUT ships it. *)

open Olc

let read f =
  let ic = open_in_bin f in
  let s = really_input_string ic (in_channel_length ic) in
  close_in ic;
  s

let write f s =
  let oc = open_out_bin f in
  output_string oc s;
  close_out oc

(* a JavaScript string literal (JSON's, which JavaScript reads too; U+2028
   and U+2029 escaped, as older JavaScript ends lines at them) *)
let js_string s =
  let n = String.length s in
  let b = Buffer.create (n + (n / 8) + 2) in
  Buffer.add_char b '"';
  let i = ref 0 in
  while !i < n do
    (match s.[!i] with
     | '"' -> Buffer.add_string b "\\\""
     | '\\' -> Buffer.add_string b "\\\\"
     | '\n' -> Buffer.add_string b "\\n"
     | '\r' -> Buffer.add_string b "\\r"
     | '\t' -> Buffer.add_string b "\\t"
     | '\xe2' when !i + 2 < n && s.[!i + 1] = '\x80' && (s.[!i + 2] = '\xa8' || s.[!i + 2] = '\xa9') ->
         Buffer.add_string b (if s.[!i + 2] = '\xa8' then "\\u2028" else "\\u2029");
         i := !i + 2
     | c when Char.code c < 32 -> Buffer.add_string b (Printf.sprintf "\\u%04x" (Char.code c))
     | c -> Buffer.add_char b c);
    incr i
  done;
  Buffer.add_char b '"';
  Buffer.contents b

let safe_name s =
  let s = String.lowercase_ascii s in
  let s = String.map (fun c -> if (c >= 'a' && c <= 'z') || (c >= '0' && c <= '9') then c else '-') s in
  if s = "" then "ol-program" else s

let build ~file ~out ~cache_gets ~instances ~static (p : Elab.program) (client : Elab.program option) =
  let need f =
    match Ol_assets.find_web_file f with
    | Some path -> read path
    | None ->
        Printf.eprintf "%s is missing; build the web runtime or set OL_WEB_DIR to the directory containing %s\n" f f;
        exit 1
  in
  (* only the platform's ports: a Worker runs no processes. "%net" is the
     net port ([to net]); "%blobs" keeps files in R2; "%access" tells the
     program who opened a WebSocket (the Durable Object implements them). *)
  let platform_ports = [ "%net"; "%blobs"; "%access" ] in
  (match List.filter (fun (_, cmd) -> not (List.mem cmd platform_ports)) p.Elab.externs with
   | [] -> ()
   | (n, cmd) :: _ ->
       Printf.eprintf "%s: the port %s (%s) is a process, and a Worker runs none; on Cloudflare a port is one of %s\n"
         file n cmd (String.concat ", " platform_ports);
       exit 1);
  let ports = List.filter (fun (n, _) -> n <> "%net") p.Elab.externs in
  let blobs = List.exists (fun (_, cmd) -> cmd = "%blobs") ports in
  let bucket = safe_name (Filename.remove_extension (Filename.basename file)) ^ "-blobs" in
  if not (Sys.file_exists out) then Sys.mkdir out 0o755;
  let asset path ctype body = (path, ctype, body) in
  let statics =
    match client with
    | None -> []
    | Some c ->
        let cdir = match p.Elab.client_file with Some (f, _) -> Filename.concat (Filename.dirname file) (Filename.dirname f) | None -> Filename.dirname file in
        let urls = List.map (fun w -> "/widgets/" ^ Filename.basename w) c.Elab.widgets in
        let art = Server.client_artifact c in
        let olc = Olart.encode art in
        [ asset "/ol.js" "text/javascript; charset=utf-8" (need "olweb.bc.js");
          asset "/client.olc" "text/plain; charset=utf-8" olc;
          (* the plans ol.js would build from it, built here once (Olart.plan_blob) *)
          asset "/client.plan" "text/plain; charset=utf-8" (Olart.plan_blob olc art);
          asset "/ol-dom.js" "text/javascript; charset=utf-8" (need "ol_dom.js") ]
        @ List.map2
            (fun w u ->
              let path = Filename.concat cdir w in
              if not (Sys.file_exists path) then begin
                Printf.eprintf "%s: the widget %s is missing\n" file path;
                exit 1
              end;
              asset u "text/javascript; charset=utf-8" (read path))
            c.Elab.widgets urls
        @ [ asset "/widgets.json" "application/json" ("[" ^ String.concat "," (List.map (fun u -> Printf.sprintf "%S" u) urls) ^ "]") ]
  in
  (* --static DIR: every file in DIR, served at its path (stylesheets, images, fonts) *)
  let content_type path =
    match String.lowercase_ascii (Filename.extension path) with
    | ".css" -> "text/css; charset=utf-8" | ".js" | ".mjs" -> "text/javascript; charset=utf-8" | ".json" -> "application/json"
    | ".html" | ".htm" -> "text/html; charset=utf-8" | ".svg" -> "image/svg+xml" | ".png" -> "image/png" | ".jpg" | ".jpeg" -> "image/jpeg"
    | ".gif" -> "image/gif" | ".webp" -> "image/webp" | ".ico" -> "image/x-icon" | ".woff2" -> "font/woff2" | ".woff" -> "font/woff"
    | ".txt" | ".md" -> "text/plain; charset=utf-8" | _ -> "application/octet-stream"
  in
  (* names that begin with a dot are what other programs keep there (.env, .git),
     not what a site shows; but a site's /.well-known is *)
  let rec walk dir prefix =
    List.concat_map
      (fun name ->
        let path = Filename.concat dir name in
        if name.[0] = '.' && not (prefix = "" && name = ".well-known") then (Printf.printf "  left out: %s\n" path; [])
        else if Sys.is_directory path then walk path (prefix ^ "/" ^ name)
        else [ asset (prefix ^ "/" ^ name) (content_type name) (read path) ])
      (List.sort compare (Array.to_list (Sys.readdir dir)))
  in
  let statics =
    statics
    @ match static with
      | Some dir when Sys.file_exists dir && Sys.is_directory dir -> walk dir ""
      | Some dir -> Printf.eprintf "%s: --static %s is not a directory\n" file dir; exit 1
      | None -> []
  in
  let files =
    String.concat ",\n"
      (List.map
         (fun (path, ctype, body) ->
           Printf.sprintf "  %s: [%s, %s, %s]" (js_string path) (js_string ctype) (js_string body)
             (js_string ("\"" ^ Digest.to_hex (Digest.string body) ^ "\"")))
         statics)
  in
  let clock = List.exists (fun (d : Oc_core.reldecl) -> d.Oc_core.rname = "clock") p.Elab.prog.Oc_core.decls in
  let server = Olart.encode_server (Server.server_artifact p) in
  (* build: names this version of the program in the ETags of cached replies *)
  write (Filename.concat out "ol-files.js")
    (Printf.sprintf
       "// Written by `ol-cloudflare %s`: do not edit.\n\
        export const server = %s;\n\
        export const files = {\n%s\n};\n\
        export const config = { cacheGets: %b, build: %s, instances: %b, clock: %b, ports: {%s} };\n"
       (Filename.basename file) (js_string server) files cache_gets
       (js_string (String.sub (Digest.to_hex (Digest.string server)) 0 12))
       instances clock
       (String.concat ", " (List.map (fun (n, cmd) -> js_string n ^ ": " ^ js_string cmd) ports)));
  write (Filename.concat out "olserve.js") (need "olserve.bc.js");
  write (Filename.concat out "worker.js") Worker_js.text;
  let toml = Filename.concat out "wrangler.toml" in
  let wrote_toml = not (Sys.file_exists toml) in
  if wrote_toml then
    write toml
      (Printf.sprintf
         "# Written once by `ol-cloudflare`; yours to change (it is not rewritten).\n\
          name = %S\n\
          main = \"worker.js\"\n\
          compatibility_date = \"2025-09-01\"\n\
          # node:crypto, for password_hash (PBKDF2) at native speed\n\
          compatibility_flags = [\"nodejs_compat\"]\n\n\
          [[durable_objects.bindings]]\n\
          name = \"OL\"\n\
          class_name = \"OLProgram\"\n\n\
          [[migrations]]\n\
          tag = \"v1\"\n\
          new_sqlite_classes = [\"OLProgram\"]\n\
          %s%s\n\
          # Cloudflare Access in front of the app: the Worker checks each request's\n\
          # assertion and gives the program the user's email as the header x-ol-user.\n\
          # [vars]\n\
          # ACCESS_TEAM_DOMAIN = \"team.cloudflareaccess.com\"\n\
          # ACCESS_AUD = \"the Access application's audience tag\"\n\n\
          [observability]\n\
          enabled = true\n"
         (safe_name (Filename.remove_extension (Filename.basename file)))
         (if clock then "\n# clock(rid) ticks: once a minute\n[triggers]\ncrons = [\"* * * * *\"]\n" else "")
         (if blobs then
            Printf.sprintf
              "\n# the blobs port: files, outside the state (create the bucket first: wrangler r2 bucket create %s)\n[[r2_buckets]]\nbinding = \"BLOBS\"\nbucket_name = %S\n"
              bucket bucket
          else ""));
  Printf.printf "wrote %s: worker.js, olserve.js, ol-files.js (the server, %d static files)%s\n" out (List.length statics)
    (if wrote_toml then ", wrangler.toml" else " (wrangler.toml kept)");
  let has_cron () =
    let t = read toml in
    let rec at i = i + 5 <= String.length t && (String.sub t i 5 = "crons" || at (i + 1)) in
    at 0
  in
  if clock && not wrote_toml && not (has_cron ()) then
    Printf.printf "  the program reads clock(rid): wrangler.toml needs a cron trigger ([triggers] crons = [\"* * * * *\"])\n";
  if blobs then Printf.printf "  the blobs port keeps files in R2: the bucket %s, bound as BLOBS in wrangler.toml\n" bucket;
  if instances then Printf.printf "  instances: each lives at /i/NAME/, in a Durable Object of its own\n";
  List.iter
    (fun (n : Elab.net_info) ->
      List.iter
        (fun (_, parts) ->
          List.iter
            (function Ast.NSecret k -> Printf.printf "  [to net] %s sends the secret %s: wrangler secret put %s\n" n.Elab.net_name k k | Ast.NLit _ -> ())
            parts)
        n.Elab.net_headers)
    p.Elab.nets;
  Printf.printf "deploy: cd %s && npx wrangler deploy   (try it first: npx wrangler dev)\n" out
