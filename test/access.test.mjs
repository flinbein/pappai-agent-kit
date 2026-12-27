import assert from 'node:assert/strict';
import test from 'node:test';
import { checkAccount, McpLease } from '../src/access.mjs';
import { OperationError } from '../src/runtime.mjs';

const LEASES = {
  USER: {parentId: 'CALLER', to: ['PROFILE', 'MAIN']}, FOREIGN: {parentId: 'CALLER', to: ['OTHER', 'MAIN']}, UNSHARED: {parentId: 'CALLER', to: ['PROFILE']},
  MCP: {parentId: 'PROFILE', to: ['MAIN']}, MCP2: {parentId: 'OTHER', to: ['MAIN']},
};
const runtime = {call: async (node, method) => {
  const l = LEASES[node];
  if (!l) throw new OperationError({code: 'pappai.not_found'});
  return method === '$.node.get' ? {id: node, type: 'lease', parentId: l.parentId} : {to: l.to, suspended: node === 'ASLEEP', delegate: false};
}};
const call = {from: 'MAIN', lease: 'P1', holder: 'PROFILE'};
const check = (input, c = call) => checkAccount(runtime, {call: c, self: 'MAIN', ...input});

test('a profile passes the leases that are its own to pass', async () => {
  await check({userLease: 'USER', mcpLease: 'MCP'});
  await check({userLease: 'USER'});
  await check({mcpLease: 'MCP'});
});

test('any other lease is refused the same way', async () => {
  for (const input of [{userLease: 'FOREIGN'}, {userLease: 'UNSHARED'}, {userLease: 'NONE'}, {userLease: 'USER', mcpLease: 'MCP2'}, {mcpLease: 'USER'}])
    await assert.rejects(check(input), {code: 'permission_denied', message: 'The lease is not available'}, JSON.stringify(input));
});

test('an agent in a session of the main APP is no profile, though the main APP holds every lease', async () => {
  await assert.rejects(check({userLease: 'USER'}, {from: 'CALLER', lease: 'UNSHARED', holder: 'MAIN'}), {code: 'permission_denied'});
  await assert.rejects(check({}, {from: 'CALLER', lease: 'UNSHARED', holder: 'MAIN'}), {code: 'permission_denied'});
});

test('account methods work only through the lease of a profile', async () => {
  await assert.rejects(check({userLease: 'USER'}, {from: 'CALLER', lease: null, holder: null}), {code: 'permission_denied', message: /lease of a profile/});
});

test('a call restricted by other nodes is not the profile\'s own', async () => {
  await check({userLease: 'USER'}, {...call, restrictedBy: []});
  await assert.rejects(check({userLease: 'USER'}, {...call, restrictedBy: [{id: 'SOMEBODY', type: 'user'}]}), {code: 'permission_denied', message: /lease of a profile/});
});

test('the MCP lease carries the filters and follows the configuration', async () => {
  const calls = [];
  const lease = new McpLease({call: async (...a) => { if (a[1] === '$.lease.get') return {}; calls.push(a); return {id: `L${calls.length}`}; }}, 'ME');
  assert.equal(await lease.ensure({main: 'MAIN', mcp: []}), null);
  assert.equal(calls.length, 0);
  const mcp = [{node: 'GH', tools: {allow: ['get_*']}}, {node: 'WIKI'}];
  const rules = [{node: 'GH', methods: {'mcp.use': {properties: {tools: {const: {allow: ['get_*']}}}, required: ['tools']}}}, {node: 'WIKI', methods: 'mcp.use'}];
  assert.deepEqual(await Promise.all([lease.ensure({main: 'MAIN', mcp}), lease.ensure({main: 'MAIN', mcp})]), ['L1', 'L1']);
  assert.deepEqual(calls, [['ME/+', '$.new.lease', {name: 'mcp', to: ['MAIN'], rpc: rules, delegate: false, bind: 'app'}]]);
  assert.equal(await lease.ensure({main: 'MAIN', mcp: [mcp[1]]}), 'L1');
  assert.deepEqual(calls[1], ['L1', '$.permissions.set', {permissions: [rules[1]]}]);
  assert.equal(await lease.ensure({main: 'MAIN2', mcp: [mcp[1]]}), 'L4');
  assert.deepEqual(calls[2], ['L1', '$.node.delete', {}]);
});

test('a lease that could not be made is tried again', async () => {
  let n = 0;
  const lease = new McpLease({call: async () => { if (!n++) throw new OperationError({code: 'pappai.permission_denied'}); return {id: 'L'}; }}, 'ME');
  await assert.rejects(lease.ensure({main: 'MAIN', mcp: [{node: 'A'}]}), {code: 'pappai.permission_denied'});
  assert.equal(await lease.ensure({main: 'MAIN', mcp: [{node: 'A'}]}), 'L');
});

test('a lease that somebody closed is made again', async () => {
  let n = 0, gone = false;
  const lease = new McpLease({call: async (_, method) => { if (method === '$.new.lease') { gone = false; return {id: `L${++n}`}; } if (gone) throw new OperationError({code: 'pappai.not_found'}); return {}; }}, 'ME');
  const ensure = () => lease.ensure({main: 'MAIN', mcp: [{node: 'A'}]});
  assert.deepEqual([await ensure(), await ensure()], ['L1', 'L1']);
  gone = true;
  assert.deepEqual([await ensure(), await ensure()], ['L2', 'L2']);
  gone = true;
  assert.equal(await lease.ensure({main: 'MAIN2', mcp: [{node: 'A'}]}), 'L3');
});
