// ol-dom.js: draws a client program's page, and does nothing else.
//
// The client program (compiled and checked by ol; ol.js runs it) derives
// its whole page every tick, as facts:
//
//   node(kind, key, parent, pkey, pos, tag)  an element, under the element
//                                            (parent, pkey) or under "root",
//                                            ordered among its siblings by pos
//   text(kind, key, value)                   the element's text, before its children
//   attr(kind, key, name, value)             an attribute
//
// and this file makes the DOM match them. It turns a click on a button, link,
// checkbox or [data-click] element into click(kind, key) (a link with an href
// is followed instead, unless it has data-click: in place when it leads to
// this page with other query parameters or to a sibling instance's page, see
// inPage below, else by the browser), and a form's submission into
// submitted(kind, key) plus field(name, value) for each named field. A form with data-native is
// left to the browser (a plain upload; not in a native host, whose window stays on its page).
// An element drawn with autofocus takes the focus when it appears.
//
// Text fields, keys and files, for editors:
//
//   edited(kind, key, value, start, end)   a field drawn with data-edit: its text and
//                                          selection, offsets in UTF-8 bytes like ol's
//                                          strings (after a pause in typing, and
//                                          always before any other event)
//   keydown(kind, key, combo)              a key the element lists in data-keys
//                                          ("mod+b enter shift+tab", mod being Ctrl or
//                                          Cmd); the key does nothing else, and the
//                                          tick also has the element's edited fact
//   file(kind, key, name, data, w, h)      a file chosen in an <input type=file>, or
//                                          pasted or dropped on a [data-files] element,
//                                          as a data: URL; with data-max-px, a larger
//                                          image is scaled down to JPEG (w, h: its size)
//   output set_text(kind, key, value, start, end)
//                                          replace a field's text and selection (the
//                                          part that differs, so undo still works) Messages to and from the server go over the platform's WebSocket,
// encoded and decoded by the verified core (ol.js), not here.
//
// A program that declares them also gets, on every tick:
//
//   now(ms)              the browser's clock (and then a tick every second)
//   param(name, value)   the page URL's query parameters
//   random(hex)          128 fresh random bits from the browser's crypto
//   stored(key, value)   what it saved in this browser, with output
//                        store(key, value) (an empty value forgets the key)
//
// Run by a native host instead (runtime/desktop, which defines window.olhost
// before this file runs), ticks go to the host, which runs the program on the
// native core and calls olhost.handle with each result; the host supplies the
// clock and its own inputs, and there is no server to fetch from or talk to.
//
// Trusted, like the server's HTTP code, and kept small: it holds no
// application logic. Text is always text (it never parses HTML); it refuses
// event-handler attributes, script-like elements and every URL that is not
// http(s), mailto or a path (data: only as the picture of an <img>); and it
// leaves out any element whose parents do not lead to the root. In a sandbox
// (ol run --sandbox, which sets OL_SANDBOX), a URL may only lead back to the
// server: the page then cannot send what it shows anywhere else.
(function () {
  "use strict";
  // attributes the browser reads by presence: a "false" value removes them
  const BOOL_ATTRS = new Set(["disabled", "open", "autofocus", "required", "multiple", "readonly", "hidden", "autoplay", "controls", "loop", "muted", "novalidate", "default"]);
  const ROOT = "root";
  const app = document.getElementById("app");
  const ident = (kind, key) => kind + "\u0000" + key;
  let prog = null;
  let ws = null;

  // ---- what a page may hold, and where it may go ----
  // The same text in every copy of this file (outcome-lang-web's
  // web/ol-dom.js, outcome-lang's docs/assets/ol-dom.js), down to the line
  // that ends it: a test in each repository fails when its copy changes, and
  // says to change the other.
  const BLOCKED = new Set(["script", "object", "embed", "base", "frame", "frameset", "style", "link", "meta"]);
  const SANDBOX = typeof OL_SANDBOX !== "undefined" && OL_SANDBOX === true;
  const HOST = typeof window.olhost === "object" && window.olhost ? window.olhost : null;
  // An iframe shows a web page (http or https, or a path on this server;
  // never srcdoc), always
  // sandboxed by this file with FRAME_SANDBOX (the program cannot set it); a
  // sandboxed server (OL_SANDBOX) draws none. With data-load, its page
  // having loaded is widget(kind, key, "load", src).
  // Never combine allow-scripts with allow-same-origin: a same-origin framed
  // document could remove its own sandbox attribute and access the parent.
  const FRAME_SANDBOX = "allow-scripts allow-forms allow-popups allow-modals allow-downloads";
  const URL_ATTRS = new Set(["href", "src", "action", "formaction", "xlink:href", "srcdoc", "srcset", "imagesrcset",
    "poster", "ping", "background", "cite", "data", "codebase", "manifest", "longdesc", "usemap"]);

  // Strip C0 control chars and ASCII spaces as WHATWG URL parsers do before
  // checking URL schemes.
  function cleanUrl(value) {
    return String(value).replace(/[\u0000-\u0020]/g, "");
  }

  // A path on this server: no scheme, no other host. Browsers drop tabs,
  // newlines and leading spaces from URLs and read "\" as "/", so this does too.
  function localUrl(value) {
    const u = cleanUrl(value);
    return !/^[a-z][a-z0-9+.-]*:/i.test(u) && !/^[\\/][\\/]/.test(u);
  }

  // another site is named with its scheme: //host is refused
  function safeUrl(value) {
    const u = cleanUrl(value);
    if (localUrl(u)) return true;
    return /^(https?|mailto):/i.test(u);
  }

  // the URLs of an attribute: srcset has several, each before its size, and so has ping
  function urlsOf(name, value) {
    if (name === "srcset" || name === "imagesrcset") return value.split(",").map(s => s.trim().split(/\s/)[0]);
    return name === "ping" ? value.trim().split(/\s+/) : [value];
  }

  // a picture as a data: URL (what file(...) gives the program), for an <img>
  // only: there even an SVG runs no script and loads nothing
  function dataImage(name, value, tag) {
    return tag === "img" && name === "src" && /^data:image\/[a-z0-9.+-]+[;,]/i.test(cleanUrl(value.slice(0, 200)));
  }

  function safeStyle(value) {
    // Reject CSS escapes, comments, expression(), url(), image-set(), and @import.
    if (/\\|\/\*|expression|url\s*\(|image-set\s*\(|@import/i.test(value)) return false;
    return true;
  }

  function attrAllowed(name, value, tag) {
    const n = name.toLowerCase();
    if (tag === "iframe" && (n === "srcdoc" || n === "sandbox" || n === "allow" || (n === "src" && !/^https?:\/\//i.test(cleanUrl(value)) && !localUrl(value))))
      return false;
    if (n.startsWith("on") || n === "srcdoc" || (n === "style" && !safeStyle(value))) return false;
    if (URL_ATTRS.has(n) && !dataImage(n, value, tag)) {
      if (!urlsOf(n, value).every(safeUrl)) return false;
      if (SANDBOX && (n === "srcset" || n === "imagesrcset" || n === "ping" || !localUrl(value))) return false;
    }
    return /^[a-z][a-z0-9_:.-]*$/i.test(name);
  }

  // The page of a native host's window (HOST) is the app: no form and no link
  // takes the window elsewhere, but for a link to a place in the page itself.
  // (The host may refuse such a move too, and open web links in a browser;
  // this holds whatever it does.)
  const browserSubmits = form => !HOST && form.hasAttribute("data-native");
  function keepPage(e) {
    const path = e.composedPath ? e.composedPath() : [e.target];
    const link = path.find(n => n && n.hasAttribute && /^(a|area)$/i.test(n.tagName) && (n.hasAttribute("href") || n.hasAttribute("xlink:href")));
    if (!link) return;
    const inPage = cleanUrl(link.getAttribute("href") || "")[0] === "#" && !(link.target && link.target !== "_self");
    if (!inPage || e.type !== "click") e.preventDefault();
  }
  // ---- the end of what every copy has ----

  // A renderer keeps the elements drawn under one root: the page's (#app),
  // or an element another program draws into (a desktop host's terminals:
  // olhost.renderInto). An element that holds another program's page
  // (el._olSub) keeps its children: its own renderer owns them.
  function renderer(root) {
  const els = new Map(); // ident -> element
  let previous = null; // one owned snapshot, never the caller's mutable arrays
  const sameAttrs = (a, b) => a.size === b.size && [...a].every(([n, v]) => b.get(n) === v);
  const sameContent = (a, b) => b && a.tag === b.tag && a.text === b.text && sameAttrs(a.attrs, b.attrs);
  const sameNode = (a, b) => sameContent(a, b) && a.parent === b.parent && a.pos === b.pos;
  function render(out) {
    // what the facts ask for
    const want = new Map();
    for (const [kind, key, parent, pkey, pos, tag] of out.node || []) {
      const t = String(tag).toLowerCase();
      if (!/^[a-z][a-z0-9-]*$/.test(t) || BLOCKED.has(t) || (t === "iframe" && SANDBOX)) { console.warn("ol-dom: refused element", tag); continue; }
      want.set(ident(kind, key),
        { kind, key, parent: parent === ROOT ? ROOT : ident(parent, pkey), pos, tag: t, text: null, attrs: new Map() });
    }
    for (const [kind, key, value] of out.text || []) {
      const w = want.get(ident(kind, key));
      if (w) w.text = String(value);
    }
    for (const [kind, key, name, value] of out.attr || []) {
      const w = want.get(ident(kind, key));
      if (!w) continue;
      if (attrAllowed(String(name), String(value), w.tag)) w.attrs.set(String(name), String(value));
      else console.warn("ol-dom: refused attribute", name);
    }
    // only elements whose parents lead to the root: no orphans, no cycles
    const reach = new Map();
    const reaches = (i, seen) => {
      if (reach.has(i)) return reach.get(i);
      const w = want.get(i);
      let r;
      if (!w) r = false;
      else if (w.parent === ROOT) r = true;
      else if (seen.has(i)) r = false;
      else { seen.add(i); r = reaches(w.parent, seen); }
      reach.set(i, r);
      return r;
    };
    for (const i of want.keys()) reaches(i, new Set());
    for (const i of want.keys()) if (!reach.get(i)) want.delete(i);
    // Invariant: identical effective page facts perform zero DOM writes and
    // no post-render callbacks, even when rows arrive in a different order.
    if (previous && want.size === previous.size && [...want].every(([i, w]) => sameNode(w, previous.get(i)))) return false;
    // elements that are gone, or became another tag
    for (const [i, el] of els) {
      const w = want.get(i);
      if (!w || !reach.get(i) || w.tag !== el.tagName.toLowerCase()) { el.remove(); els.delete(i); }
    }
    // create the new ones; bring text and attributes up to date
    const fresh = [];
    for (const [i, w] of want) {
      if (!reach.get(i)) continue;
      let el = els.get(i);
      if (!el) {
        el = document.createElement(w.tag); el._ol = [w.kind, w.key]; els.set(i, el); fresh.push(el);
        if (w.tag === "iframe") el.setAttribute("sandbox", FRAME_SANDBOX); // before it has a src
      }
      // A change elsewhere must not reset a field, restart a custom widget,
      // or touch attributes/text of this unchanged element.
      else if (previous && sameContent(w, previous.get(i))) continue;
      for (const a of [...el.attributes]) if (!w.attrs.has(a.name) && !(w.tag === "iframe" && a.name === "sandbox")) el.removeAttribute(a.name);
      for (const [n, v] of w.attrs) {
        if (n === "value" && "value" in el) { if (el.value !== v && document.activeElement !== el) el.value = v; }
        else if (n === "checked" && "checked" in el) { if (el.checked !== (v !== "false")) el.checked = v !== "false"; }
        else if (n === "selected" && "selected" in el) { if (el.selected !== (v !== "false")) el.selected = v !== "false"; }
        // the other boolean attributes: present when true, absent when "false"
        else if (BOOL_ATTRS.has(n)) { if (v === "false") el.removeAttribute(n); else if (el.getAttribute(n) !== v) el.setAttribute(n, v); }
        else if (el.getAttribute(n) !== v) el.setAttribute(n, v);
      }
      if (w.text !== null) {
        if (!el._olText) el._olText = document.createTextNode("");
        if (el._olText.data !== w.text) el._olText.data = w.text;
      } else if (el._olText) { el._olText.remove(); el._olText = null; }
    }
    // every element in its place: text first, then children by (pos, kind, key)
    const children = new Map();
    for (const [i, w] of want) {
      if (!reach.get(i)) continue;
      if (!children.has(w.parent)) children.set(w.parent, []);
      children.get(w.parent).push(i);
    }
    const order = (a, b) => {
      const x = want.get(a), y = want.get(b);
      // keys may be numbers or BigInts (beyond 2^53): compare, do not subtract
      return (x.pos < y.pos ? -1 : x.pos > y.pos ? 1 : 0) || (x.kind < y.kind ? -1 : x.kind > y.kind ? 1 : x.key < y.key ? -1 : x.key > y.key ? 1 : 0);
    };
    const place = (parentEl, pid) => {
      const list = (children.get(pid) || []).sort(order);
      const kids = [];
      if (parentEl._olText) kids.push(parentEl._olText);
      for (const i of list) kids.push(els.get(i));
      let at = 0;
      for (const k of kids) {
        if (parentEl.childNodes[at] !== k) parentEl.insertBefore(k, parentEl.childNodes[at] || null);
        at++;
      }
      if (!parentEl._olSub) while (parentEl.childNodes.length > at) parentEl.removeChild(parentEl.lastChild);
      for (const i of list) place(els.get(i), i);
    };
    place(root, ROOT);
    // a new element drawn with autofocus takes the focus (the browser only
    // does that for the page it loads)
    const af = fresh.find(el => el.hasAttribute("autofocus"));
    if (af) af.focus();
    previous = want;
    return true;
  }
  return { render, els };
  }
  const main = renderer(app);
  const render = main.render;
  const els = main.els;
  // another program's page, drawn inside el (which then keeps its children)
  if (HOST) HOST.renderInto = (el, out) => {
    if (!el._olSub) { el._olSub = renderer(el); }
    return el._olSub.render(out || {});
  };

  // what the browser tells every tick, for the inputs the program declares
  let declared = new Set();
  function storagePrefix() {
    return META_REL && BASE ? "ol:" + BASE.pathname + ":" : "ol:";
  }
  function env() {
    const e = {};
    if (HOST) return e; // the host knows the time, and has no URL or storage of the page
    if (declared.has("now")) e.now = [[Date.now()]];
    if (declared.has("param")) e.param = [...new Map([...new URLSearchParams(location.search)].reverse())].reverse(); // first value of each
    if (declared.has("random")) {
      const b = crypto.getRandomValues(new Uint8Array(16));
      e.random = [[Array.from(b, x => x.toString(16).padStart(2, "0")).join("")]];
    }
    if (declared.has("stored")) {
      e.stored = [];
      const prefix = storagePrefix();
      try {
        for (let i = 0; i < localStorage.length; i++) {
          const k = localStorage.key(i);
          if (k && k.startsWith(prefix)) e.stored.push([k.slice(prefix.length), localStorage.getItem(k)]);
        }
      } catch (_) { /* storage blocked: nothing stored */ }
    }
    return e;
  }
  function save(rows) {
    const prefix = storagePrefix();
    for (const [k, v] of rows || [])
      try { if (v === "") localStorage.removeItem(prefix + k); else localStorage.setItem(prefix + k, String(v)); }
      catch (_) { /* storage blocked */ }
  }

  function handle(r) {
    save(r.out && r.out.store);
    for (const text of r.send || []) if (ws && ws.readyState === 1) ws.send(text);
    // the copy of the server's state changed without a tick: derive the page
    // again, once for a burst of changes (a snapshot is one message per fact)
    if (r.synced) { resync(); return; }
    const painted = render(r.out || {});
    if (painted && HOST && HOST.rendered) HOST.rendered();
    for (const row of (r.out && r.out.set_text) || []) setText(row);
    // the program's own state changed in this tick (a toggle, a selection):
    // draw what it now shows at once, rather than at the next event
    if (r.changed && !again) { again = true; try { handle(prog.tick(env())); } finally { again = false; } }
  }
  let again = false;
  // The copy of the server's state changed without a tick (a snapshot is one
  // message per fact, hundreds on opening a case): derive the page again
  // once the burst pauses, and at least every 250 ms while it goes on, not
  // once per message.
  let syncTimer = null, syncSince = 0;
  function resync() {
    const now = performance.now();
    if (!syncSince) syncSince = now;
    clearTimeout(syncTimer);
    syncTimer = setTimeout(() => { syncTimer = null; syncSince = 0; handle(prog.tick(env())); }, now - syncSince > 250 ? 0 : 40);
  }
  const act = inputs => {
    if (!prog) return;
    if (!inputs.edited) flushEdit(); // the program never acts on stale text
    if (HOST) { HOST.tick(inputs); return; } // the result comes back through olhost.handle
    handle(prog.tick(Object.assign(env(), inputs)));
  };

  // ---- text fields: edited, keydown, set_text ----
  const enc = new TextEncoder();
  const u8 = s => enc.encode(s).length;
  // the UTF-16 index of UTF-8 byte offset n in s
  const fromU8 = (s, n) => {
    let b = 0, i = 0;
    while (i < s.length && b < n) {
      const c = s.codePointAt(i);
      b += c < 0x80 ? 1 : c < 0x800 ? 2 : c < 0x10000 ? 3 : 4;
      i += c >= 0x10000 ? 2 : 1;
    }
    return i;
  };
  const editFact = el => {
    const v = el.value, s = el.selectionStart == null ? v.length : el.selectionStart;
    const e = el.selectionEnd == null ? s : el.selectionEnd;
    return [el._ol[0], el._ol[1], v, u8(v.slice(0, s)), u8(v.slice(0, e))];
  };
  const factKey = f => f.slice(2).join("\u0000");
  const lastEdit = new WeakMap();
  const EDIT_MS = 150;
  let editTimer = null, editEl = null;
  function dropPending(el) { if (editEl === el) { clearTimeout(editTimer); editTimer = null; editEl = null; } }
  function flushEdit() {
    const el = editEl;
    if (!el) return;
    dropPending(el);
    if (!el.isConnected || !el._ol) return;
    const f = editFact(el);
    if (lastEdit.get(el) === factKey(f)) return;
    lastEdit.set(el, factKey(f));
    act({ edited: [f] });
  }
  function noteEdit(e) {
    const el = e.target;
    if (!el || !el._ol || !el.hasAttribute || !el.hasAttribute("data-edit") || e.isComposing) return;
    if (editEl && editEl !== el) flushEdit();
    editEl = el;
    clearTimeout(editTimer);
    editTimer = setTimeout(flushEdit, EDIT_MS);
  }
  for (const ev of ["input", "select", "keyup", "mouseup", "focusin", "compositionend"]) app.addEventListener(ev, noteEdit);
  app.addEventListener("focusout", e => { if (e.target === editEl) flushEdit(); });

  app.addEventListener("keydown", e => {
    const el = e.target;
    if (!el || !el._ol || !el.dataset || !el.dataset.keys || e.isComposing) return;
    let k = e.key.toLowerCase();
    if (k === " ") k = "space";
    const mod = e.ctrlKey || e.metaKey;
    const combo = (mod ? "mod+" : "") + (e.altKey ? "alt+" : "") + (e.shiftKey && (mod || e.altKey || k.length > 1) ? "shift+" : "") + k;
    if (!el.dataset.keys.split(/\s+/).includes(combo)) return;
    e.preventDefault();
    if (editEl && editEl !== el) flushEdit();
    dropPending(el);
    const edited = [];
    if (el.hasAttribute("data-edit")) { const f = editFact(el); lastEdit.set(el, factKey(f)); edited.push(f); }
    act({ keydown: [[el._ol[0], el._ol[1], combo]], edited });
  });

  function setText(row) {
    const [kind, key, value0, s, e] = row;
    const el = els.get(ident(kind, key));
    if (!el || !("value" in el)) return;
    const value = String(value0), old = el.value;
    el.focus();
    if (old !== value) {
      let a = 0;
      while (a < old.length && a < value.length && old[a] === value[a]) a++;
      let b = 0;
      while (b < old.length - a && b < value.length - a && old[old.length - 1 - b] === value[value.length - 1 - b]) b++;
      el.setSelectionRange(a, old.length - b);
      // through the browser's editing, so it lands on the undo stack
      if (!document.execCommand("insertText", false, value.slice(a, value.length - b)) || el.value !== value) el.value = value;
    }
    if (el.setSelectionRange) el.setSelectionRange(fromU8(value, s), fromU8(value, e));
    dropPending(el);
    lastEdit.set(el, factKey(editFact(el)));
  }

  // ---- files ----
  const loadImg = src => new Promise((ok, no) => { const i = new Image(); i.onload = () => ok(i); i.onerror = no; i.src = src; });
  async function readFile(el, f) {
    const url = await new Promise((ok, no) => {
      const r = new FileReader(); r.onload = () => ok(String(r.result)); r.onerror = () => no(r.error); r.readAsDataURL(f);
    });
    if (!f.type.startsWith("image/")) return [f.name, url, 0, 0];
    let img;
    try { img = await loadImg(url); } catch (_) { return [f.name, url, 0, 0]; }
    let w = img.naturalWidth || 0, h = img.naturalHeight || 0;
    const max = +(el.dataset.maxPx || 0);
    if (max > 0 && w > 0 && h > 0 && (w > max || h > max || f.size > 500000)) {
      const k = Math.min(1, max / Math.max(w, h));
      w = Math.max(1, Math.round(w * k)); h = Math.max(1, Math.round(h * k));
      const c = document.createElement("canvas"); c.width = w; c.height = h;
      const g = c.getContext("2d"); g.fillStyle = "#fff"; g.fillRect(0, 0, w, h); g.drawImage(img, 0, 0, w, h);
      return [f.name, c.toDataURL("image/jpeg", 0.86), w, h];
    }
    return [f.name, url, w, h];
  }
  async function sendFiles(el, files) {
    for (const f of files) {
      let r;
      try { r = await readFile(el, f); } catch (err) { console.warn("ol-dom: could not read", f.name, err); continue; }
      if (el._ol) act({ file: [[el._ol[0], el._ol[1], ...r]] });
    }
  }
  app.addEventListener("change", e => {
    const el = e.target;
    if (el && el._ol && el.type === "file" && el.files && el.files.length) { const fs = [...el.files]; el.value = ""; sendFiles(el, fs); return; }
    // a field with data-submit submits its form as it changes (a select that filters a list)
    if (el && el.hasAttribute && el.hasAttribute("data-submit") && el.form) el.form.requestSubmit();
  });
  const dropTarget = t => { const el = t && t.closest ? t.closest("[data-files]") : null; return el && el._ol && app.contains(el) ? el : null; };
  app.addEventListener("paste", e => {
    const el = dropTarget(e.target);
    const fs = el ? [...((e.clipboardData && e.clipboardData.files) || [])] : [];
    if (fs.length) { e.preventDefault(); sendFiles(el, fs); }
  });
  app.addEventListener("dragover", e => {
    if (dropTarget(e.target) && [...e.dataTransfer.types].includes("Files")) e.preventDefault();
  });
  app.addEventListener("drop", e => {
    const el = dropTarget(e.target);
    const fs = el ? [...e.dataTransfer.files] : [];
    if (fs.length) { e.preventDefault(); sendFiles(el, fs); }
  });

  if (HOST) for (const type of ["click", "auxclick"]) app.addEventListener(type, keepPage, true);
  app.addEventListener("click", e => {
    const t = e.target.closest("button, a, input[type=checkbox], input[type=radio], [data-click]");
    if (!t || !t._ol || !app.contains(t)) return;
    if (t.tagName === "A") {
      if (t.hasAttribute("href") && !t.hasAttribute("data-click")) { if (inPage(t, e)) e.preventDefault(); return; } // a link: followed
      e.preventDefault();
    }
    if (t.tagName === "BUTTON" && t.form && t.type === "submit") return; // its form's submission follows
    act({ click: [[t._ol[0], t._ol[1]]] });
  });
  // a widget (a custom element the client program loads) reports what
  // happened as CustomEvent("ol", {detail: {name, value}}), which becomes
  // widget(kind, key, name, value) for the element ol drew it as
  app.addEventListener("ol", e => {
    let t = e.target;
    while (t && !t._ol && t !== app) t = t.parentNode || t.host;
    if (!t || !t._ol || !e.detail) return;
    act({ widget: [[t._ol[0], t._ol[1], String(e.detail.name), String(e.detail.value)]] });
  });
  // a frame drawn with data-load: its page loaded (load does not bubble: caught going down)
  app.addEventListener("load", e => {
    const t = e.target;
    if (!t || t.tagName !== "IFRAME" || !t._ol || !t.hasAttribute("data-load")) return;
    act({ widget: [[t._ol[0], t._ol[1], "load", String(t.getAttribute("src") || "")]] });
  }, true);
  app.addEventListener("submit", e => {
    const f = e.target;
    if (browserSubmits(f)) return; // a file upload to the server's blobs port
    e.preventDefault();
    if (!f._ol) return;
    const fields = [], named = new Set(); // the first value of each name, as for a server's form
    for (const el of f.elements)
      if (el.name && !el.disabled && !named.has(el.name) && ((el.type !== "checkbox" && el.type !== "radio") || el.checked)) {
        named.add(el.name);
        fields.push([el.name, String(el.value)]);
      }
    act({ submitted: [[f._ol[0], f._ol[1]]], field: fields });
    f.reset();
  });

  // `ol run --dev`: the server says when the program changed (reload) and
  // how its proof is going; a small badge shows it, and a failure's text
  let dev = false;
  const DEV = "\u0001ol-dev ";
  let badge = null;
  function devMessage(m) {
    if (m.kind === "reload") { location.reload(); return; }
    if (!badge) {
      badge = document.createElement("div");
      badge.style.cssText = "position:fixed;right:12px;bottom:12px;z-index:2147483647;max-width:min(720px,90vw);" +
        "font:12px/1.4 ui-monospace,monospace;color:#fff;background:#1b1b1f;border:1px solid #444;padding:6px 10px;" +
        "box-shadow:0 4px 18px rgba(0,0,0,.4);cursor:pointer;white-space:pre-wrap;max-height:60vh;overflow:auto";
      badge.addEventListener("click", () => { badge.dataset.open = badge.dataset.open ? "" : "1"; show(); });
      document.body.appendChild(badge);
    }
    badge.state = m.state; badge.text = m.text || "";
    badge.dataset.open = (m.state === "failed" || m.state === "error") ? "1" : "";
    show();
  }
  function show() {
    const label = { proving: "ol: proving\u2026", proved: "ol: proved \u2713", failed: "ol: NOT proved (click)", error: "ol: does not compile" }[badge.state] || badge.state;
    badge.style.borderColor = { proving: "#b58900", proved: "#2aa198", failed: "#dc322f", error: "#dc322f" }[badge.state] || "#444";
    badge.textContent = badge.dataset.open && badge.text ? label + "\n\n" + badge.text : label;
  }

  // Where the program's files are: the root, or <meta name="ol-base" content="./"> for a
  // page served below it (an instance on Cloudflare: /i/NAME/). Ignored in SANDBOX mode
  // or when not a safe local URL so page HTML cannot redirect client.plan / widgets.
  const RAW_META = SANDBOX ? "" : ((document.querySelector('meta[name="ol-base"]') || {}).content || "");
  const META = RAW_META !== "" && localUrl(RAW_META) ? RAW_META : "";
  const META_REL = META !== "" && !/^[\\/]/.test(META); // "./": the page's own directory
  // Native hosts load their shell at about:blank (WebView2 NavigateToString).
  // There is no server base there, and resolving "/" against it throws before
  // HOST.handle is installed. Only browser clients fetch program files.
  let BASE = HOST ? null : new URL(META || "/", location.href);
  const rebase = () => { if (HOST) return false; const b = new URL(META || "/", location.href); const moved = b.href !== BASE.href; BASE = b; return moved; };
  const at = p => new URL(p.replace(/^\//, ""), BASE).href;
  let navigated = false; // the page was followed in place to another instance, not yet connected
  function connect() {
    const s = ws = new WebSocket(at("ws").replace(/^http/, "ws"));
    let opened = false;
    s.onopen = () => { opened = true; navigated = false; prog.reset(); act({ connected: [[]] }); };
    s.onmessage = e => {
      if (dev && typeof e.data === "string" && e.data.startsWith(DEV)) { devMessage(JSON.parse(e.data.slice(DEV.length))); return; }
      handle(prog.receive(e.data, env()));
    };
    // a page followed in place that is not this program's: the browser loads it instead
    s.onclose = () => { if (navigated && !opened) location.reload(); else setTimeout(connect, 1000); };
  }
  // A link to this page with other query parameters is followed in place: the
  // URL changes, the program sees its new param facts, and nothing loads
  // again. So is one to a sibling instance's page (/i/X/ to /i/Y/, when
  // ol-base is relative): the program starts afresh, connected to that
  // instance. Any other link, one opened with a modifier key or in another
  // target, a download or an anchor in this page is the browser's.
  function inPage(a, e) {
    if (HOST || !prog || e.button !== 0 || e.metaKey || e.ctrlKey || e.shiftKey || e.altKey || e.defaultPrevented) return false;
    if ((a.target && a.target !== "_self") || a.hasAttribute("download")) return false;
    let u;
    try { u = new URL(a.getAttribute("href"), location.href); } catch (_) { return false; }
    if (u.origin !== location.origin) return false;
    if (u.pathname === location.pathname) {
      if (u.hash && u.search === location.search) return false;
      go(u.href, false);
      return true;
    }
    const dir = p => p.replace(/[^/]*\/$/, "");
    if (!META_REL || !u.pathname.endsWith("/") || dir(u.pathname) !== dir(BASE.pathname)) return false;
    go(u.href, true);
    return true;
  }
  function go(href, other) {
    if (href !== location.href) history.pushState(null, "", href);
    window.scrollTo(0, 0);
    if (other) { rebase(); switchInstance(); } else act({});
  }
  // another instance's page: the program starts afresh, on a connection to it
  function switchInstance() {
    if (ws) { ws.onclose = null; ws.onmessage = null; ws.close(); ws = null; }
    if (editEl) dropPending(editEl);
    prog = prog.fresh();
    navigated = true;
    act({});
    connect();
  }
  // back and forward between pages followed in place
  window.addEventListener("popstate", () => { if (HOST || !prog) return; if (rebase()) switchInstance(); else act({}); });
  if (HOST) {
    // a desktop app: compiled and proved by `ol build`; its widgets came with the page
    prog = HOST;
    declared = new Set(HOST.inputs());
    HOST.handle = handle;
    HOST.act = act;
    if (declared.has("now")) setInterval(() => act({}), 1000);
    act({});
    return;
  }
  // compiled, and its properties proved, by ol before the server started: here it only runs.
  // client.plan holds the program with the plans the compiler built for it (a hash line, then
  // base64), when the server has it; else, or if it cannot be read, client.olc is the program's text.
  const fromPlan = fetch(at("client.plan")).then(r => { if (!r.ok) return null; dev = r.headers.get("X-OL-Dev") === "1"; return r.text(); }).catch(() => null).then(plan => {
    const nl = plan ? plan.indexOf("\n") : -1;
    if (nl <= 0) return null;
    const bin = atob(plan.slice(nl + 1)), bytes = new Uint8Array(bin.length);
    for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
    try { return OL.load(undefined, plan.slice(0, nl), bytes); } catch (e) { console.warn("client.plan:", e.message); return null; }
  });
  fromPlan.then(p => p || fetch(at("client.olc")).then(r => { dev = r.headers.get("X-OL-Dev") === "1"; return r.text(); }).then(text => {
    try { return OL.load(text); }
    catch (e) { app.textContent = "client.olc: " + e.message; throw e; }
  })).then(p => {
    prog = p;
    console.info("client program\n" + prog.report().join("\n"));
    declared = new Set(prog.inputs());
    if (SANDBOX) return;
    return fetch(at("widgets.json")).then(r => r.ok ? r.json() : []).catch(() => [])
      .then(urls => Promise.all(urls.filter(u => typeof u === "string" && localUrl(u)).map(u => import(at(u)).catch(err => console.error("widget " + u, err)))));
  }).then(() => {
    if (declared.has("now")) setInterval(() => act({}), 1000);
    act({});
    connect();
  });
})();
