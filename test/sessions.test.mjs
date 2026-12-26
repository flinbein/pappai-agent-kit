import assert from 'node:assert/strict';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { OperationError } from '../src/runtime.mjs';
import { SessionIndex, sweepLeases, visible } from '../src/sessions.mjs';

const index = t => { const i = new SessionIndex(join(mkdtempSync(join(tmpdir(), 'kit-index-')), 'sessions.sqlite')); t.after(() => i.close()); return i; };

test('a row survives a restart with its settings', t => {
  const file = join(mkdtempSync(join(tmpdir(), 'kit-index-')), 'sessions.sqlite');
  const first = new SessionIndex(file);
  first.add({session: 's', owner: 'P1', lease: 'L', settings: {model: 'm', project: {skills: false}}});
  first.update('s', {mcpLease: 'M', settings: {model: 'n'}});
  first.close();
  const again = new SessionIndex(file);
  t.after(() => again.close());
  assert.deepEqual(again.get('s'), {session: 's', owner: 'P1', lease: 'L', mcpLease: 'M', settings: {model: 'n'}});
  assert.equal(again.get('other'), null);
  assert.throws(() => again.update('s', {colour: 1}), /colour/);
});

test('sessions are found by their lease and by the lease of their profile', t => {
  const i = index(t);
  i.add({session: 'a', owner: null, lease: 'L'}); i.add({session: 'b', owner: 'P1', lease: 'L'}); i.add({session: 'c', owner: 'P1', lease: 'K'});
  assert.deepEqual([i.byLease('L').map(r => r.session), i.byLease('P1').map(r => r.session), i.owned('P1'), i.owned(undefined)], [['a', 'b'], ['b', 'c'], ['b', 'c'], ['a', 'b', 'c']]);
  i.remove('b');
  assert.deepEqual(i.owned('P1'), ['c']);
});

test('a profile sees its own sessions; a foreign one looks like a missing one', t => {
  const i = index(t);
  i.add({session: 'mine', owner: 'P1', lease: 'L'}); i.add({session: 'foreign', owner: 'P2', lease: 'L'}); i.add({session: 'direct', owner: null, lease: 'L'});
  const through = {lease: 'P1', from: 'MAIN'}, direct = {lease: null, from: 'SOMEBODY'};
  assert.equal(visible(i.get('mine'), through).session, 'mine');
  for (const s of ['foreign', 'direct', 'none']) assert.throws(() => visible(i.get(s), through), {code: 'agent.session_not_found', message: 'No such session'});
  for (const s of ['mine', 'foreign', 'direct']) assert.equal(visible(i.get(s), direct).session, s);
  assert.throws(() => visible(i.get('none'), direct), {code: 'agent.session_not_found'});
});

test('the sweep removes sessions of deleted leases and nothing else', async t => {
  const i = index(t);
  for (const [session, lease, owner] of [['a', 'GONE', null], ['b', 'SUSPENDED', null], ['c', 'BROKEN', null], ['d', 'OK', 'GONE']]) i.add({session, lease, owner});
  const removed = [], asked = [];
  await sweepLeases({call: async lease => {
    asked.push(lease);
    if (lease === 'GONE') throw new OperationError({code: 'pappai.not_found'});
    if (lease === 'BROKEN') throw new OperationError({code: 'closed'});
    return {suspended: lease === 'SUSPENDED'};
  }}, i, row => removed.push(row.session));
  assert.deepEqual([removed.sort(), asked.sort()], [['a', 'd'], ['BROKEN', 'GONE', 'OK', 'SUSPENDED']]);
});
