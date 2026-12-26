// What ol-dom.js lets a page hold, and where it lets the page go, in a
// browser and in a native host (window.olhost), on a small stand-in for the
// DOM. OL_DOM_JS can name another copy of the file.
const test = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const source = fs.readFileSync(process.env.OL_DOM_JS || path.join(__dirname, '../web/ol-dom.js'), 'utf8');

class Node_ {
  constructor(tag) { this.tagName = tag.toUpperCase(); this.childNodes = []; this.parentNode = null; this.map = new Map(); this.on = []; this.elements = []; }
  get attributes() { return [...this.map].map(([name, value]) => ({name, value})); }
  get target() { return this.map.get('target') || ''; }
  setAttribute(k, v) { this.map.set(k, String(v)); }
  getAttribute(k) { return this.map.has(k) ? this.map.get(k) : null; }
  hasAttribute(k) { return this.map.has(k); }
  removeAttribute(k) { this.map.delete(k); }
  insertBefore(c) { this.childNodes.push(c); c.parentNode = this; return c; }
  removeChild(c) { this.childNodes = this.childNodes.filter(x => x !== c); }
  remove() { if (this.parentNode) this.parentNode.removeChild(this); }
  addEventListener(type, f, capture = false) { this.on.push([type, f, !!capture]); }
  contains(n) { for (; n; n = n.parentNode) if (n === this) return true; return false; }
  closest(selector) {
    const tags = selector.split(',').map(s => s.trim());
    for (let n = this; n; n = n.parentNode)
      if (tags.some(s => s === n.tagName.toLowerCase() || (s === '[data-click]' && n.hasAttribute('data-click')))) return n;
    return null;
  }
  reset() {}
}

// A page drawn from facts, and the events the program got of it
function page(facts, {host = true, sandbox = false} = {}) {
  const app = new Node_('div'), ticks = [];
  const olhost = {inputs: () => [], tick: x => ticks.push(x)};
  const prog = {tick: x => { ticks.push(x); return {out: facts}; }, inputs: () => [], report: () => []};
  const made = [];
  const context = {
    window: {addEventListener() {}, ...(host ? {olhost} : {})},
    document: {getElementById: () => app, querySelector: () => null, addEventListener() {},
      createElement: tag => { const e = new Node_(tag); made.push(e); return e; }, createTextNode: data => ({data, remove() {}})},
    location: {href: 'https://app.test/', origin: 'https://app.test', pathname: '/', search: ''},
    fetch: async url => ({ok: !/plan$/.test(url), headers: {get: () => null}, text: async () => 'program', json: async () => []}),
    OL: {load: () => prog}, WebSocket: class {},
    URL, URLSearchParams, TextEncoder, console: {warn() {}, info() {}, error() {}},
    setTimeout, clearTimeout, setInterval() {}, ...(sandbox ? {OL_SANDBOX: true} : {}),
  };
  vm.runInNewContext(source, context);
  if (host) olhost.handle({out: facts});
  return {
    made, ticks, app,
    ready: new Promise(r => setTimeout(r, 20)),
    // an event at an element, down and up; whether the browser goes on with it
    send(type, target, more = {}) {
      const e = {type, target, button: 0, defaultPrevented: false, preventDefault() { this.defaultPrevented = true; }, ...more};
      const path = [];
      for (let n = target; n; n = n.parentNode) path.push(n);
      e.composedPath = () => path;
      for (const [capture, nodes] of [[true, [...path].reverse()], [false, path]])
        for (const n of nodes) for (const [t, f, c] of n.on) if (t === type && c === capture) f(e);
      return !e.defaultPrevented;
    },
  };
}
const one = (tag, attrs) => ({node: [['k', 1, 'root', 0, 0, tag]], attr: Object.entries(attrs).map(([n, v]) => ['k', 1, n, v])});
const allowed = (tag, name, value, options) => page(one(tag, {[name]: value}), options).made[0]?.getAttribute(name) === value;

test('in a native host no link takes the window elsewhere', () => {
  for (const [attrs, stays] of [
    [{href: 'https://example.org/'}, true], [{href: '/other'}, true], [{href: 'mailto:a@example.org'}, true], [{href: '?a=1'}, true],
    [{href: 'https://example.org/#here'}, true], [{href: '#top', target: '_blank'}, true],
    [{href: '#top'}, false], [{href: ' #top', target: '_self'}, false],
  ]) {
    const p = page(one('a', attrs));
    assert.equal(p.send('click', p.made[0]), !stays, JSON.stringify(attrs));
    assert.equal(p.send('auxclick', p.made[0], {button: 1}), false, JSON.stringify(attrs));
    assert.deepEqual(p.ticks.filter(t => t.click), [], 'the program hears of no click');
  }
  // what is inside a link is the link
  const p = page({node: [['a', 1, 'root', 0, 0, 'a'], ['b', 1, 'a', 1, 0, 'b']], attr: [['a', 1, 'href', 'https://example.org/']]});
  assert.equal(p.send('click', p.made[1]), false);
});

test('a link drawn with data-click is still a click', () => {
  const p = page(one('a', {href: 'https://example.org/', 'data-click': ''}));
  assert.equal(p.send('click', p.made[0]), false);
  assert.deepEqual(JSON.parse(JSON.stringify(p.ticks.filter(t => t.click))), [{click: [['k', 1]]}]);
});

test('a frame drawn with data-load still says that its page loaded', () => {
  const p = page(one('iframe', {src: 'https://example.org/', 'data-load': ''}));
  p.send('load', p.made[0]);
  assert.equal(p.ticks.filter(t => t.widget).length, 1);
});

test('a data-native form is the browser\'s, and in a native host the program\'s', async () => {
  const facts = one('form', {'data-native': '', action: '/__blob'});
  const inHost = page(facts);
  assert.equal(inHost.send('submit', inHost.made[0]), false);
  assert.equal(inHost.ticks.filter(t => t.submitted).length, 1);
  const inBrowser = page(facts, {host: false});
  await inBrowser.ready;
  assert.equal(inBrowser.send('submit', inBrowser.made[0]), true);
  assert.equal(inBrowser.ticks.filter(t => t.submitted).length, 0);
});

test('in a browser, links are the browser\'s', async () => {
  const p = page(one('a', {href: 'https://example.org/'}), {host: false});
  await p.ready;
  assert.equal(p.send('click', p.made[0]), true);
});

test('another site is named with its scheme', () => {
  for (const v of ['//evil.example/', '/\\evil.example', '\\\\evil.example', ' //evil.example', '/\t/evil.example'])
    for (const [tag, name] of [['a', 'href'], ['img', 'src'], ['iframe', 'src'], ['form', 'action'], ['button', 'formaction']])
      assert.ok(!allowed(tag, name, v), `${tag} ${name} ${JSON.stringify(v)}`);
  for (const v of ['https://example.org/', '/a//b', 'a/b', '?q=//x', '#a']) assert.ok(allowed('a', 'href', v), v);
});

test('every URL of an attribute that has several is looked at', () => {
  assert.ok(allowed('img', 'srcset', 'a.png 1x, https://example.org/b.png 2x'));
  assert.ok(!allowed('img', 'srcset', 'a.png 1x, //evil.example/b.png 2x'));
  assert.ok(!allowed('img', 'srcset', 'a.png 1x, javascript:x 2x'));
  assert.ok(!allowed('a', 'ping', 'https://example.org/ //evil.example/'));
  for (const n of ['srcset', 'ping']) assert.ok(!allowed(n === 'ping' ? 'a' : 'img', n, 'a.png', {sandbox: true}), n);
  for (const o of [{}, {sandbox: true}]) assert.ok(!allowed('iframe', 'srcdoc', '<p>', o));
});

test('a data: URL is a picture, and only in an <img>', () => {
  const png = 'data:image/png;base64,iVBORw0KGgo=';
  assert.ok(allowed('img', 'src', png));
  assert.ok(allowed('img', 'src', png, {sandbox: true}));
  for (const [tag, name, v] of [['a', 'href', png], ['iframe', 'src', png], ['video', 'src', png], ['img', 'srcset', png],
    ['img', 'src', 'data:text/html,<script>1</script>'], ['iframe', 'src', 'data:text/html,x'], ['a', 'href', 'data:text/html,x']])
    assert.ok(!allowed(tag, name, v), `${tag} ${name} ${v}`);
});

// The rules of what a page may hold are the same in every copy of ol-dom.js:
// here, and docs/assets/ol-dom.js in outcome-lang, whose docs/test.mjs has the
// same number. To change them, change both files, then both numbers.
const RULES = '388bd19cacc6cdf0b25ca4fe2e49bee2145bc7c6202f9031f3f519206375abf1';
test('the shared rules are the ones every copy has', () => {
  const text = source.replace(/\r\n/g, '\n');
  const i = text.indexOf('  // ---- what a page may hold, and where it may go ----\n'), j = text.indexOf('  // ---- the end of what every copy has ----\n');
  assert.ok(i > 0 && j > i);
  assert.equal(crypto.createHash('sha256').update(text.slice(i, j)).digest('hex'), RULES,
    'the shared rules of ol-dom.js changed: change docs/assets/ol-dom.js in outcome-lang too, then RULES in both tests');
});
