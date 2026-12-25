// The large-state benchmark of the browser core (ol.js), for node
// (bench/browser/state.mjs) and headless Chrome (bench/browser/chrome.mjs):
// load time, an empty tick, a keyed read, a read through a view that orders
// the state otherwise (byv), and ticks that write into the state (a new key
// after every other, and a new value for a key in the middle); then a shared
// copy (Replica.apply_set) filled one message at a time, and a tick that
// reads it. Every result is checked; a stack overflow is reported where one
// happens. The programs are runtime/bench/browser_state.ml's.
//
//   olStateBench(OL, file, sizes, log, { stateOnly, copyOnly })
//
// [file(name)] gives the text of DIR/name (state-N.olc, state-N.plan).
// Times are medians over batches (a browser's clock is coarse: Chrome's
// moves in steps of 0.1 ms), each batch's time divided by its length.
(function (g) {
  g.olStateBench = function (OL, file, sizes, log, opts) {
    opts = opts || {};
    const median = xs => { const s = [...xs].sort((a, b) => a - b); return s[s.length >> 1]; };
    let iter = 0;
    function time(f, batches, per) {
      const xs = [];
      for (let b = 0; b < batches; b++) {
        const t0 = performance.now();
        for (let j = 0; j < per; j++) f(iter++);
        xs.push((performance.now() - t0) / per);
      }
      return median(xs);
    }
    function attempt(label, f) {
      try { return f(); } catch (e) {
        log(`${label}: ${e instanceof RangeError ? "stack overflow (" + e.message + ")" : "error " + e.message}`);
        return undefined;
      }
    }
    function check(ok, what) { if (!ok) throw new Error(what); }
    const value = k => (k * 7) % 1000;
    const fmt = x => x === undefined ? "-" : x.toFixed(4);
    const b64 = s => { const bin = atob(s), u = new Uint8Array(bin.length); for (let i = 0; i < bin.length; i++) u[i] = bin.charCodeAt(i); return u; };

    if (!opts.copyOnly) for (const n of sizes) {
      const text = file(`state-${n}.olc`), plan = file(`state-${n}.plan`);
      const nl = plan.indexOf("\n");
      const hash = plan.slice(0, nl), bytes = b64(plan.slice(nl + 1).trim());
      let warned = false;
      const warn = console.warn; console.warn = (...a) => { warned = true; warn(...a); };
      const t0 = performance.now();
      const prog = attempt(`state ${n}: load`, () => OL.load(text, hash, bytes));
      const loadMs = performance.now() - t0;
      console.warn = warn;
      if (!prog) continue;
      const first = attempt(`state ${n}: first tick`, () => { const t = performance.now(); prog.tick({}); return performance.now() - t; });
      if (first === undefined) continue;
      const empty = attempt(`state ${n}: empty tick`, () => time(() => prog.tick({}), 21, 50));
      const keyed = attempt(`state ${n}: keyed read`, () => time(i => {
        const k = (i * 7919) % n, r = prog.tick({ poke: [[k]] });
        check(r.out.got && r.out.got.length === 1 && r.out.got[0][0] === value(k), `keyed read of ${k}: ${JSON.stringify(r.out.got)}`);
      }, 21, 20));
      // byv(v, k): every k with v = k * 7 mod 1000; the view is built (sorted) on the first read
      const probe = attempt(`state ${n}: view read`, () => {
        const t = performance.now();
        const r = prog.tick({ probe: [[7]] });
        let want = 0; for (let k = 0; k < n; k++) if (value(k) === 7) want++;
        check(r.out.hit && r.out.hit.length === want, `view read: ${r.out.hit && r.out.hit.length} keys, not ${want}`);
        return performance.now() - t;
      });
      const viewed = probe === undefined ? undefined : attempt(`state ${n}: view read again`, () => time(i => {
        const v = (i * 13) % 1000, r = prog.tick({ probe: [[v]] });
        check(r.out.hit && r.out.hit.length > 0, `view read of ${v} found nothing`);
      }, 21, 5));
      // writes: a new key after every other (n + i), then a new value for a key in the middle
      let w = 0, m = 0;
      const added = attempt(`state ${n}: write at the end`, () => time(() => { prog.tick({ put: [[n + w, value(n + w)]] }); w++; }, 11, 5));
      const changed = attempt(`state ${n}: write in the middle`, () => time(() => { prog.tick({ put: [[(n >> 1) + m, 5]] }); m++; }, 11, 5));
      if (added !== undefined && changed !== undefined) attempt(`state ${n}: written`, () => {
        let r = prog.tick({ poke: [[n + w - 1]] });
        check(r.out.got && r.out.got.length === 1 && r.out.got[0][0] === value(n + w - 1), `written key ${n + w - 1}: ${JSON.stringify(r.out.got)}`);
        r = prog.tick({ poke: [[(n >> 1) + m - 1]] });
        check(r.out.got && r.out.got.length === 1 && r.out.got[0][0] === 5, `rewritten key: ${JSON.stringify(r.out.got)}`);
        check(prog.state("item").length === n + w, `item holds ${prog.state("item").length} rows, not ${n + w}`);
      });
      log(`state ${n} facts: load ${loadMs.toFixed(1)} ms${warned ? " (client.plan not read)" : ""}, first tick ${first.toFixed(1)} ms, ` +
        `empty tick ${fmt(empty)} ms, keyed read ${fmt(keyed)} ms, view read ${probe === undefined ? "-" : probe.toFixed(1)} ms first then ${fmt(viewed)} ms, ` +
        `write ${fmt(added)} ms at the end, ${fmt(changed)} ms in the middle`);
    }

    // A shared copy filled by n messages, then a tick that reads it.
    if (!opts.stateOnly) for (const n of sizes) {
      const prog = OL.load(file(`state-${sizes[0]}.olc`));
      const t0 = performance.now();
      const ok = attempt(`replica ${n}: receive`, () => { for (let i = 0; i < n; i++) prog.receive(`+cell ${i} ${i % 13}`); return true; });
      const ms = performance.now() - t0;
      if (!ok) continue;
      const tick = attempt(`replica ${n}: tick`, () => time(i => {
        const k = (n >> 1) + (i % 64), r = prog.tick({ peek: [[k]] });
        check(r.out.seen && r.out.seen.length === 1 && r.out.seen[0][0] === k % 13, `copy read of ${k}: ${JSON.stringify(r.out.seen)}`);
      }, 11, 2));
      attempt(`replica ${n}: rows`, () => check(prog.state("cell").length === n, `the copy holds ${prog.state("cell").length} rows, not ${n}`));
      log(`replica ${n} rows: ${n} receives ${ms.toFixed(0)} ms (${(1000 * ms / n).toFixed(1)} us each), tick reading it ${fmt(tick)} ms`);
    }
  };
})(typeof window !== "undefined" ? window : globalThis);
