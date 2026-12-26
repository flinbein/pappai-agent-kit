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
  const {createdAt, updatedAt, ...row} = again.get('s');
  assert.deepEqual(row, {session: 's', owner: 'P1', lease: 'L', mcpLease: 'M', settings: {model: 'n'}, title: null, preview: null, turn: null, state: {}});
  assert.ok(createdAt === updatedAt && Date.now() - createdAt < 5000);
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

test('the list is paged by the last use, and a search looks at titles and messages', t => {
  const i = index(t);
  for (let n = 1; n <= 5; n++) i.add({session: `s${n}`, owner: n === 5 ? 'P2' : 'P1', lease: 'L', title: n === 2 ? 'Fix 100% of_it' : null, updatedAt: n === 3 ? 20 : n * 10});
  const ids = page => page.rows.map(r => r.session);
  assert.deepEqual(ids(i.list({})), ['s5', 's4', 's3', 's2', 's1']);
  const first = i.list({owner: 'P1', limit: 2});
  assert.deepEqual(ids(first), ['s4', 's3']);
  // Two sessions of the same moment are on different pages, and a new one does not shift the next page.
  i.add({session: 's6', owner: 'P1', lease: 'L', updatedAt: 99});
  const second = i.list({owner: 'P1', limit: 2, cursor: first.cursor});
  assert.deepEqual([ids(second), second.cursor], [['s2', 's1'], undefined]);
  i.update('s1', {preview: 'Where is ПАПКА?'});
  assert.deepEqual(['100%', 'f_i', 'x_x', '%', 'папка'].map(search => ids(i.list({search}))), [['s2'], ['s2'], [], ['s2'], ['s1']]);
  for (const cursor of ['x', '', Buffer.from('[1]').toString('base64url'), Buffer.from('{}').toString('base64url')]) assert.throws(() => i.list({cursor}), {code: 'agent.invalid_cursor'});
});

test('turns that a restart cut are remembered', t => {
  const i = index(t);
  i.add({session: 'a', lease: 'L'}); i.add({session: 'b', lease: 'L'});
  i.update('a', {turn: 'T1'});
  assert.deepEqual(i.working().map(r => [r.session, r.turn]), [['a', 'T1']]);
  i.cut('a');
  assert.deepEqual([i.working(), i.get('a').turn, i.wasCut('a', 'T1'), i.wasCut('a', 'T2'), i.wasCut('b', 'T1')], [[], null, true, false, false]);
  i.remove('a');
  assert.equal(i.wasCut('a', 'T1'), false);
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
