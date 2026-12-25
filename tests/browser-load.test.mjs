// Build runtime/web/olweb.bc.js and @test/browser_load/fixtures first.
// OL_WEB_JS and OL_BROWSER_FIXTURES can point to an isolated dune build.
import test from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {createRequire} from 'node:module';
import {resolve} from 'node:path';

const require = createRequire(import.meta.url);
const {OL} = require(resolve(process.env.OL_WEB_JS || 'runtime/_build/default/web/olweb.bc.js'));
const fixtures = resolve(process.env.OL_BROWSER_FIXTURES || 'runtime/_build/default/test/browser_load');

function load(name, mode) {
  const text = readFileSync(resolve(fixtures, name + '.olc'), 'utf8');
  const plan = readFileSync(resolve(fixtures, name + '.plan'), 'utf8');
  const newline = plan.indexOf('\n');
  const hash = plan.slice(0, newline);
  const bytes = new Uint8Array(Buffer.from(plan.slice(newline + 1), 'base64'));
  if (mode === 'text') return OL.load(text);
  if (mode === 'plan') return OL.load(undefined, hash, bytes);
  return OL.load(text, hash, bytes);
}

for (const mode of ['text', 'plan', 'text and plan']) {
  test(`OL.load (${mode}) enforces the input premises of proved output ranges and keys`, () => {
    const loaded = load('ranges', mode);
    for (const prog of [loaded, loaded.fresh()]) {
      assert.deepEqual(prog.tick({num:[[99]], instruction:[['+']]}).out.out, [[100]]);
      assert.deepEqual(prog.tick({num:[[1]], instruction:[['-']]}).out.out, [[0]]);
      assert.throws(() => prog.tick({num:[[100]], instruction:[['+']]}), /checked input condition/);
      assert.throws(() => prog.tick({num:[[2]], instruction:[['+'],['-']]}), /input key/);
      assert.deepEqual(prog.tick({num:[[2]], instruction:[['+']]}).out.out, [[3]]);
    }
  });
  test(`OL.load (${mode}) preserves checked inputs in artifacts and rolls back mixed batches`, () => {
    const loaded = load('checked', mode);
    for (const prog of [loaded, loaded.fresh()]) {
      prog.tick({num: [[1], [99]]});
      const before = prog.state('accepted');
      assert.throws(() => prog.tick({num: [[2], [100]]}), /checked input condition failed: num/);
      assert.deepEqual(prog.state('accepted'), before);
      prog.tick({num: [[3]]});
      assert.equal(prog.state('accepted').length, 3);
    }
    const incoming = load('checked_messages', mode);
    incoming.receive('arrived 1');
    assert.throws(() => incoming.receive('arrived 100'), /checked input condition failed: arrived/);
    assert.deepEqual(incoming.state('accepted'), [[1]]);
    incoming.receive('arrived 99');
    assert.equal(incoming.state('accepted').length, 2);
  });

  test(`OL.load (${mode}) rejects multiple clicks before mutation, including receive and fresh`, () => {
    const loaded = load('counter', mode);
    for (const prog of [loaded, loaded.fresh()]) {
      prog.tick({click: [['up', 0]]});
      assert.deepEqual(prog.state('count'), [[1]]);
      const bad = {click: [['up', 0], ['down', 0]]};
      assert.throws(() => prog.tick(bad), /click allows at most one fact per tick/);
      assert.deepEqual(prog.state('count'), [[1]]);
      assert.throws(() => prog.receive('unknown', bad), /click allows at most one fact per tick/);
      assert.deepEqual(prog.state('count'), [[1]]);
      prog.tick({click: [['down', 0]]});
      assert.deepEqual(prog.state('count'), [[0]]);
    }
  });

  test(`OL.load (${mode}) permits distinct form fields and rejects conflicting keys`, () => {
    const prog = load('form', mode);
    prog.tick({submitted: [['save', 0]], field: [['a', 'one'], ['b', 'two']]});
    assert.deepEqual(prog.state('saved'), [['one', 'two']]);
    assert.throws(() => prog.tick({submitted: [['save', 0]], field: [['a', 'bad'], ['a', 'conflict'], ['b', 'two']]}), /two field facts share an input key/);
    assert.deepEqual(prog.state('saved'), [['one', 'two']]);
    prog.tick({submitted: [['save', 0]], field: [['a', 'three'], ['b', 'four']]});
    assert.deepEqual(prog.state('saved'), [['three', 'four']]);
  });

  test(`OL.load (${mode}) enforces declared message keys for direct ticks and receive extras`, () => {
    const prog = load('messages', mode);
    prog.receive('arrived 5');
    assert.deepEqual(prog.state('received'), [[5]]);
    assert.throws(() => prog.tick({arrived: [[6], [7]]}), /input key|at most one fact/);
    assert.deepEqual(prog.state('received'), [[5]]);
    assert.throws(() => prog.receive('arrived 8', {arrived: [[9]]}), /input key|at most one fact/);
    assert.deepEqual(prog.state('received'), [[5]]);
    prog.receive('arrived 10');
    assert.deepEqual(prog.state('received'), [[10]]);
  });
}

test('OL.load with a rejected plan still enforces input keys on its text fallback', () => {
  const text = readFileSync(resolve(fixtures, 'counter.olc'), 'utf8');
  const warn = console.warn;
  const warnings = [];
  let prog;
  try {
    console.warn = message => warnings.push(message);
    prog = OL.load(text, 'wrong-program', new Uint8Array());
  } finally { console.warn = warn; }
  assert.ok(warnings.some(message => /client.plan ignored/.test(message)));
  assert.throws(() => prog.tick({click: [['up', 0], ['down', 0]]}), /click allows at most one fact per tick/);
  assert.deepEqual(prog.state('count'), [[0]]);
});
