const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const source = fs.readFileSync(path.join(__dirname, '../web/ol-dom.js'), 'utf8');

test('native renderer initializes at an opaque about:blank URL', () => {
  let ticks = 0;
  const host = {inputs: () => [], tick: () => ticks++};
  const context = {
    window: {olhost: host, addEventListener() {}},
    document: {getElementById: () => ({addEventListener() {}}), querySelector: () => null, addEventListener() {}},
    location: {href: 'about:blank'},
    URL, URLSearchParams, TextEncoder, console,
    setTimeout, clearTimeout, setInterval() {},
  };
  vm.runInNewContext(source, context);
  assert.equal(typeof host.handle, 'function');
  assert.equal(typeof host.act, 'function');
  assert.equal(ticks, 1);
});

test('renderer refuses C0/tab URL bypasses, CSS escapes, and iframe allow-same-origin', () => {
  const created = [];
  function makeEl(tag) {
    const attrs = new Map();
    const el = {
      tagName: tag.toUpperCase(),
      childNodes: [],
      get attributes() { return [...attrs.entries()].map(([name, value]) => ({name, value})); },
      setAttribute(k, v) { attrs.set(k, String(v)); },
      getAttribute(k) { return attrs.get(k); },
      removeAttribute(k) { attrs.delete(k); },
      hasAttribute(k) { return attrs.has(k); },
      appendChild(c) { this.childNodes.push(c); return c; },
      insertBefore(c) { this.childNodes.push(c); return c; },
      remove() {},
      addEventListener() {},
      _attrs: attrs,
    };
    created.push(el);
    return el;
  }
  const root = makeEl('div');
  const host = {inputs: () => [], tick: () => {}};
  const context = {
    window: {olhost: host, addEventListener() {}},
    document: {
      getElementById: () => root,
      querySelector: () => null,
      addEventListener() {},
      createElement: makeEl,
      createTextNode: (t) => ({nodeType: 3, nodeValue: t, remove() {}}),
    },
    location: {href: 'https://example.test/app/'},
    URL, URLSearchParams, TextEncoder,
    console: {warn() {}, error() {}, log() {}},
    setTimeout, clearTimeout, setInterval() {},
  };
  vm.runInNewContext(source, context);
  host.handle({
    out: {
      node: [
        ['a', '1', 'root', '', 1, 'a'],
        ['f', '1', 'root', '', 2, 'iframe'],
      ],
      attr: [
        ['a', '1', 'href', 'java\tscript:alert(1)'],
        ['a', '1', 'xlink:href', 'data:text/html,<script>alert(1)</script>'],
        ['a', '1', 'style', 'background: \\75 rl(https://evil.test/x)'],
        ['a', '1', 'style', 'background: u/*x*/rl(https://evil.test/x)'],
        ['a', '1', 'title', 'ok'],
        ['f', '1', 'src', 'https://example.org/embed'],
      ],
    },
  });
  const link = created.find(e => e.tagName === 'A');
  const iframe = created.find(e => e.tagName === 'IFRAME');
  assert.ok(link);
  assert.equal(link.getAttribute('href'), undefined);
  assert.equal(link.getAttribute('xlink:href'), undefined);
  assert.equal(link.getAttribute('style'), undefined);
  assert.equal(link.getAttribute('title'), 'ok');
  assert.ok(iframe);
  const sandbox = iframe.getAttribute('sandbox') || '';
  assert.ok(sandbox.includes('allow-scripts'));
  assert.ok(!sandbox.includes('allow-same-origin'));
});
