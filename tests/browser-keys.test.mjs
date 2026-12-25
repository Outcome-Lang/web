// Build with docs/build.sh, then: node --test docs/browser-keys.test.mjs
// OL_PLAY_JS can name a freshly built compiler for an isolated build directory.
import test from 'node:test';
import assert from 'node:assert/strict';
import {createRequire} from 'node:module';
import {resolve} from 'node:path';
const require = createRequire(import.meta.url);
const {OLPlay} = require(process.env.OL_PLAY_JS ? resolve(process.env.OL_PLAY_JS) : './play/olplay.bc.js');

const counter = `
state count(n: int) { key (). init (0). keep. always n >= 0. }
update count(n + 1) :- click(_, "up", _), count(n).
update count(n - 1) :- click(_, "down", _), count(n), n > 0.
page { <h1>{with count(n)}{show(n)}{/with}</h1> }
`;

test('standalone browser clicks are exclusive, including direct tick calls and fresh instances', () => {
  const result = OLPlay.load(counter);
  assert.equal(result.ok, true, JSON.stringify(result.errors));
  assert.ok(result.report.some(line => line.includes('proved: key count()')));
  for (const prog of [result.prog, result.prog.fresh()]) {
    for (const kind of ['up', 'up', 'down']) prog.tick({click: [[kind, 0]]});
    assert.deepEqual(prog.state('count'), [[1]]);
    assert.throws(() => prog.tick({click: [['up', 0], ['down', 0]]}), /click allows at most one fact per tick/);
    assert.deepEqual(prog.state('count'), [[1]]);
    prog.tick({click: [['down', 0]]});
    assert.deepEqual(prog.state('count'), [[0]]);
  }
});

test('a submission carries distinct fields, while conflicting field keys are refused before mutation', () => {
  const result = OLPlay.load(`
input submitted(rid: int, kind: str, key: int)
input field(rid: int, name: str, value: str)
state saved(a: str, b: str) { key (). keep. }
upsert saved(a, b) :- submitted(_, "save", 0), field(_, "a", a), field(_, "b", b).
`);
  assert.equal(result.ok, true, JSON.stringify(result.errors));
  const {prog} = result;
  prog.tick({submitted: [['save', 0]], field: [['a', 'one'], ['b', 'two']]});
  assert.deepEqual(prog.state('saved'), [['one', 'two']]);
  assert.throws(() => prog.tick({submitted: [['save', 0]], field: [['a', 'bad'], ['a', 'conflict'], ['b', 'two']]}), /two field facts share an input key/);
  assert.deepEqual(prog.state('saved'), [['one', 'two']]);
  prog.tick({submitted: [['save', 0]], field: [['a', 'three'], ['b', 'four']]});
  assert.deepEqual(prog.state('saved'), [['three', 'four']]);
});
