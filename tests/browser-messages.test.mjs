// Long messages from the server reach a page: ol.js reads them in a loop
// (web/wire), where the core's own reader ends JavaScript's stack.
import test from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {createRequire} from 'node:module';
import {resolve} from 'node:path';
import {pathToFileURL} from 'node:url';

const require = createRequire(import.meta.url);
const {OL} = require(resolve(process.env.OL_WEB_JS || 'dist/test/olweb.bc.js'));
const fixtures = resolve(process.env.OL_BROWSER_FIXTURES || 'dist/test/fixtures');
const encode = (name, ...fields) => [name, ...fields.map((f) =>
  typeof f === 'string' ? Buffer.byteLength(f) + ':' + f : typeof f === 'boolean' ? (f ? 't' : 'f') : String(f))].join(' ');

test('a message of any length', () => {
  const prog = OL.load(readFileSync(resolve(fixtures, 'words.olc'), 'utf8'));
  for (const text of ['short', 'x'.repeat(8_000), 'x'.repeat(20_000), 'one two, né '.repeat(80_000)]) {
    prog.receive(encode('said', text));
    assert.deepEqual(prog.state('last'), [[text]]);
  }
  // one that is not of the declared shape is still none
  prog.receive(encode('said', 'x'.repeat(20_000)) + ' ');
  assert.equal(prog.state('last')[0][0].length, 'one two, né '.length * 80_000);
});

test('a copy of the server\'s state takes long facts, and gives them up', async () => {
  const {files} = await import(pathToFileURL(resolve(process.env.OL_WORKERS || 'dist/test/workers', 'todo/ol-files.js')).href);
  const prog = OL.load(files['/client.olc'][1]), title = 'long title '.repeat(10_000);
  prog.receive(encode('+todo', 1, 'first', false));
  prog.receive(encode('+todo', 2, title, true));
  assert.deepEqual(prog.state('todo'), [[1, 'first', false], [2, title, true]]);
  prog.receive(encode('-todo', 2, title, true));
  assert.deepEqual(prog.state('todo'), [[1, 'first', false]]);
});
