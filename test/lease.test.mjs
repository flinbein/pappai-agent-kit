import assert from 'node:assert/strict';
import test from 'node:test';
import { callersOf, checkLease } from '../src/lease.mjs';
import { OperationError } from '../src/runtime.mjs';

const runtime = (lease, parentId = 'CALLER') => ({call: async (node, method) => {
  assert.equal(node, 'L');
  if (lease instanceof Error) throw lease;
  return method === '$.node.get' ? {id: 'L', type: 'lease', parentId} : {to: ['ME', 'X'], suspended: false, delegate: true, ...lease};
}});
const check = (r, extra = {}) => checkLease(r, {lease: 'L', call: {from: 'CALLER'}, self: 'ME', ...extra});

test('the caller\'s own lease to this APP passes', async () => {
  assert.deepEqual((await check(runtime({}))).to, ['ME', 'X']);
  assert.ok(await check(runtime({delegate: false})));
});

test('every lease that is not the caller\'s to this APP looks the same', async () => {
  const refused = {code: 'permission_denied', message: 'The lease is not available'};
  await assert.rejects(check(runtime({}, 'OTHER')), refused);
  await assert.rejects(check(runtime({to: ['X']})), refused);
  for (const code of ['pappai.permission_denied', 'pappai.not_found']) await assert.rejects(check(runtime(new OperationError({code, message: 'L is hidden'}))), refused);
  await assert.rejects(check(runtime({}), {lease: 5}), refused);
});

test('whoever restricts the call must own the lease as well', async () => {
  const by = (...restrictedBy) => check(runtime({}), {call: {from: 'CALLER', restrictedBy}});
  assert.ok(await by());
  assert.ok(await by({id: 'CALLER', type: 'app'}, {id: 'ITS_LEASE', type: 'lease', lessor: 'CALLER'}));
  await assert.rejects(by({id: 'CALLER', type: 'app'}, {id: 'AUTHOR', type: 'user'}), {code: 'permission_denied', message: 'The lease is not available'});
  await assert.rejects(by({id: 'L2', type: 'lease', lessor: 'AUTHOR'}), {code: 'permission_denied'});
});

test('a call has the caller and whoever restricts it', () => {
  assert.deepEqual(callersOf({from: 'A'}), ['A']);
  assert.deepEqual(callersOf({from: 'A', restrictedBy: [{id: 'L', type: 'lease', lessor: 'B'}, {id: 'C', type: 'user'}]}), ['A', 'B', 'C']);
});

test('a suspended lease and one without the delegation it needs are told apart', async () => {
  await assert.rejects(check(runtime({suspended: true})), {code: 'lease_suspended'});
  for (const delegate of [false, 0]) await assert.rejects(check(runtime({delegate}), {delegate: true}), {code: 'lease_delegate'});
  assert.ok(await check(runtime({}), {delegate: true}));
});

test('a lost connection is not a refusal', async () => {
  await assert.rejects(check(runtime(new OperationError({code: 'closed'}))), {code: 'closed'});
});
