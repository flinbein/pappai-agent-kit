import assert from 'node:assert/strict';
import test from 'node:test';
import { pappaiCall } from '../src/bridge.mjs';

const run = async script => (await pappaiCall({node: 'N', command: process.execPath, prefix: ['-e', script, '--']})().closed).error;

test('the error of pappai call is found among its other output', async () => {
  const error = {code: 'pappai.permission_denied', message: 'no'};
  assert.deepEqual(await run(`console.error('${JSON.stringify(error)}\\nFatal Python error\\n  <no Python frame>'); process.exit(134)`), error);
  assert.deepEqual(await run(`console.error('error: no connection to pappai'); process.exit(1)`), {code: 'failed', message: 'error: no connection to pappai'});
  assert.equal(await run(''), undefined);
  // A result printed to stderr is not an error.
  assert.equal(await run(`console.error('{"done": true}')`), undefined);
});
