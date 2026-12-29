import assert from 'node:assert/strict';
import { fileURLToPath } from 'node:url';
import test from 'node:test';
import { spawnMcp } from '../src/bridge.mjs';
import { openServers, serverCommands } from '../src/mcp.mjs';

const FAKE = fileURLToPath(new URL('fake-mcp.mjs', import.meta.url));
function open(t, {failures = {}, ...options}) {
  const spawned = [];
  const link = openServers({lease: 'L', mcpLease: 'M', mcp: [], pappai: false, ...options,
    connect: (server, session) => { spawned.push([server.node ?? 'pappai', session]); return spawnMcp(process.execPath, [FAKE, server.node ? `GitHub ${server.node}` : 'pappai', ...(failures[server.node] ? [failures[server.node]] : [])]); }});
  t.after(() => link.close());
  return Object.assign(link, {spawned});
}
const use = (server, name, signal) => server.upstream.request('tools/call', {name, arguments: {}}, signal);

test('servers are named after themselves, and the name stays', async t => {
  const first = open(t, {mcp: [{node: 'A'}, {node: 'B'}], pappai: true, reserved: ['github_b']});
  assert.deepEqual(await first.probe(), [{node: 'A', ok: true}, {node: 'B', ok: true}]);
  assert.deepEqual(first.servers.map(s => s.name), ['github_a', 'github_b_2', 'pappai']);
  const again = open(t, {mcp: [{node: 'C'}, {node: 'A'}], names: first.names});
  assert.deepEqual(again.servers.map(s => s.name), ['mcp_1', 'github_a']);
});

test('the tools of pappai wait for the session', async t => {
  const link = open(t, {pappai: true}), [own] = link.servers, answer = own.upstream.request('tools/list');
  link.bind('S');
  assert.equal((await answer).result.tools.length, 4);
  assert.deepEqual(link.spawned, [['pappai', 'S']]);
});

test('a refused connection is named with the permission it needs and works once it is given', async t => {
  const failures = {B: 'pappai.permission_denied'}, link = open(t, {mcp: [{node: 'B'}], failures}), [b] = link.servers;
  assert.deepEqual(await link.probe(), [{node: 'B', ok: false, error: {code: 'pappai.permission_denied', hint: 'Give this APP the permission {"node":"B","methods":"mcp.use"}'}}]);
  assert.equal(b.upstream.hello, null);
  delete failures.B;
  assert.equal((await use(b, 'whoami')).result.content[0].text, 'GitHub B 1');
  assert.equal(b.upstream.hello.serverInfo.name, 'GitHub B');
});

test('news of the tools are heard, also after the server came back', async t => {
  const link = open(t, {mcp: [{node: 'A'}]}), [{upstream}] = link.servers;
  let news = 0;
  upstream.onTools = () => news++;
  assert.equal((await use({upstream}, 'grow')).result.content[0].text, 'more');
  assert.equal(news, 1);
  assert.match((await use({upstream}, 'crash')).error.message, /connection was lost/);
  assert.equal((await use({upstream}, 'whoami')).result.content[0].text, 'GitHub A 1');
  assert.equal(news, 2);
});

test('the servers are reached through the leases', () => {
  assert.deepEqual(serverCommands({lease: 'L', mcpLease: 'M'}, {node: 'A', tools: {allow: ['x']}}), ['--as', 'M', 'call', 'A', 'mcp.use', '{"tools":{"allow":["x"]}}', '--stdin', '--stdout']);
  assert.deepEqual(serverCommands({lease: 'L', mcpLease: 'M'}, {node: 'A'}), ['--as', 'M', 'call', 'A', 'mcp.use', '{}', '--stdin', '--stdout']);
  assert.deepEqual(serverCommands({lease: 'L', mcpLease: null}, {node: 'A'}), ['call', 'A', 'mcp.use', '{}', '--stdin', '--stdout']);
  const own = serverCommands({lease: 'L', mcpLease: 'M'}, {pappai: true}, 'S');
  assert.deepEqual(own.slice(0, 6), ['--as', 'L', '--tag', 'session=S', 'mcp', '--tools']);
  assert.ok(!/exec|subscribe/.test(own[6]) && own[6].includes('pappai_call'));
});
