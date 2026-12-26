// tools/test.sh builds olserve.js and the programs (tests/browser_load).
import test from 'node:test';
import assert from 'node:assert/strict';
import {createRequire} from 'node:module';
import {readFileSync} from 'node:fs';
import {resolve} from 'node:path';
const require = createRequire(import.meta.url);
const {OLServer} = require(resolve(process.env.OL_SERVE_JS || 'dist/test/olserve.bc.js'));
const fixtures = resolve(process.env.OL_BROWSER_FIXTURES || 'dist/test/fixtures');

test('server checks the whole event before evaluating any rule, including messages', () => {
  let evaluated = 0;
  globalThis.OL_HOST_CRYPTO = {pbkdf2: () => { evaluated++; return 'a'.repeat(64); }};
  const prog = OLServer.load(readFileSync(resolve(fixtures, 'contracts.ols'), 'utf8'));
  let time = 100;
  const http = (method, target) => prog.http(++time, method, target, '', '', [], '');
  for (const [method, target, diagnostic] of [
    ['POST','/rejected','request'],
    ['GET','/rejected?good=1&bad=2','form'],
    ['GET','/rejected?value=1&other=2','key form'],
  ]) {
    evaluated = 0;
    const result = http(method, target);
    assert.equal(result.ok, false, method + ' ' + target);
    assert.equal(result.status, 500);
    assert.match(result.why, new RegExp(diagnostic));
    assert.match(result.body, /^the request failed/);
    for (const field of ['adds','dels','sends','ports']) assert.deepEqual(result[field], []);
    assert.equal(evaluated, 0, 'rejected input must not execute the password_hash rule');
  }
  const good = http('GET','/accepted');
  assert.equal(good.ok, true);
  assert.ok(evaluated > 0, 'valid input must execute the same rule');
  assert.equal(good.adds.length, 1);
  const opened = prog.open(++time);
  const bad = prog.message(++time, opened.conn, 'arrived 100');
  assert.equal(bad.ok, false);
  assert.deepEqual(bad.adds, []);
  const recovered = prog.message(++time, opened.conn, 'arrived 99');
  assert.equal(recovered.ok, true);
  assert.equal(recovered.adds.length, 1);
});
