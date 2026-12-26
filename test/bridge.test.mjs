import assert from 'node:assert/strict';
import { PassThrough } from 'node:stream';
import test from 'node:test';
import { createBridge } from '../src/bridge.mjs';
import { readLines } from '../src/lines.mjs';

const settle = (ms = 30) => new Promise(r => setTimeout(r, ms));

// A scripted MCP server behind connect(): each connection records what it got; tools/call answers unless held.
function world(t, {initialize = true, ...options} = {}) {
  const input = new PassThrough(), output = new PassThrough(), out = [], conns = [];
  readLines(output, l => out.push(JSON.parse(l)));
  let refuse = null;
  const connect = () => {
    let close;
    const conn = {stdin: new PassThrough(), stdout: new PassThrough(), got: [], killed: false, closed: new Promise(r => { close = r; }),
      kill() { conn.killed = true; close({}); }, drop: error => close({error}), send: m => conn.stdout.write(JSON.stringify({jsonrpc: '2.0', ...m}) + '\n')};
    conns.push(conn);
    if (refuse) { close({error: refuse}); return conn; }
    readLines(conn.stdin, l => {
      const m = JSON.parse(l);
      conn.got.push(m);
      if (m.method === 'initialize' && initialize) conn.send({id: m.id, result: {protocolVersion: '2025-06-18', serverInfo: {name: 's' + conns.length}, capabilities: {tools: {}}}});
      if (m.method === 'tools/list') conn.send({id: m.id, result: {tools: []}});
    });
    return conn;
  };
  const log = [];
  const done = createBridge({input, output, connect, log: m => log.push(m), delays: [5], ...options});
  t.after(() => input.end());
  const agent = m => input.write(JSON.stringify({jsonrpc: '2.0', ...m}) + '\n');
  const start = async () => { agent({id: 0, method: 'initialize', params: {protocolVersion: '2025-06-18', clientInfo: {name: 'codex'}}}); await settle(); agent({method: 'notifications/initialized'}); await settle(); };
  return {input, out, conns, agent, start, done, log, refuse: e => { refuse = e; }, reply: id => out.find(m => m.id === id)};
}
const lost = {code: -32000, message: 'The MCP connection was lost; the call may have run'};

test('passes messages both ways', async t => {
  const w = world(t);
  await w.start();
  w.agent({id: 'a', method: 'tools/list'});
  w.conns[0].send({method: 'notifications/progress', params: {progress: 1}});
  w.conns[0].send({id: 9, method: 'ping'});
  await settle();
  w.agent({id: 9, result: {}});
  await settle();
  assert.deepEqual(w.reply('a').result, {tools: []});
  assert.ok(w.out.some(m => m.method === 'notifications/progress') && w.out.some(m => m.id === 9 && m.method === 'ping'));
  assert.deepEqual(w.conns[0].got.at(-1), {jsonrpc: '2.0', id: 9, result: {}});
  assert.equal(w.conns.length, 1);
});

test('a lost connection fails the calls in flight and never repeats them', async t => {
  const w = world(t);
  await w.start();
  w.agent({id: 1, method: 'tools/call', params: {name: 'pay'}});
  await settle();
  w.conns[0].drop({code: 'config_changed'});
  await settle(60);
  assert.deepEqual(w.reply(1).error, lost);
  assert.equal(w.conns.length, 2);
  assert.equal(w.conns.flatMap(c => c.got).filter(m => m.method === 'tools/call').length, 1);
});

test('initialize is replayed and answered once', async t => {
  const w = world(t);
  await w.start();
  w.conns[0].drop();
  await settle(60);
  const [init, initialized] = w.conns[1].got;
  assert.equal(init.method, 'initialize');
  assert.deepEqual(init.params, w.conns[0].got[0].params);
  assert.equal(initialized.method, 'notifications/initialized');
  assert.equal(w.out.filter(m => m.result?.serverInfo).length, 1);
  // The bridge announces a changed list itself, so it declares that it may.
  assert.equal(w.out[0].result.capabilities.tools.listChanged, true);
  assert.ok(w.out.some(m => m.method === 'notifications/tools/list_changed'));
});

test('an initialize in flight goes to the next connection', async t => {
  const w = world(t, {initialize: false});
  w.agent({id: 0, method: 'initialize', params: {}});
  await settle();
  w.conns[0].drop();
  await settle(60);
  assert.equal(w.out.length, 0);
  w.conns[1].send({id: 0, result: {capabilities: {}}});
  await settle();
  assert.deepEqual(w.reply(0).result, {capabilities: {}});
});

test('a request during the reconnection waits for it, but not forever', async t => {
  const w = world(t, {waitMs: 150});
  await w.start();
  w.refuse({code: 'pappai.app_stopped', message: 'The app is not running'});
  w.conns[0].drop();
  await settle();
  w.agent({id: 1, method: 'tools/list'});
  await settle();
  w.refuse(null);
  await settle(60);
  assert.deepEqual(w.reply(1).result, {tools: []});
  w.refuse({code: 'pappai.app_stopped', message: 'The app is not running'});
  w.conns.at(-1).drop();
  await settle();
  w.agent({id: 2, method: 'tools/list'});
  w.agent({id: 3, method: 'tools/list'});
  w.agent({method: 'notifications/cancelled', params: {requestId: 3}});
  await settle(220);
  assert.deepEqual(w.reply(2).error, {code: -32000, message: 'The MCP connection is not available: The app is not running'});
  assert.equal(w.reply(3), undefined);
});

test('a final error ends the bridge', async t => {
  const w = world(t);
  await w.start();
  w.agent({id: 1, method: 'tools/call', params: {}});
  await settle();
  w.conns[0].drop({code: 'pappai.lease_revoked', message: 'The lease was revoked'});
  assert.deepEqual(await w.done, {exitCode: 1, error: {code: 'pappai.lease_revoked', message: 'The lease was revoked'}});
  await settle();
  assert.deepEqual(w.reply(1).error, lost);
  assert.equal(w.conns.length, 1);
});

test('a closed input ends the connection and the bridge', async t => {
  const w = world(t);
  await w.start();
  w.input.end();
  assert.deepEqual(await w.done, {exitCode: 0});
  assert.equal(w.conns[0].killed, true);
});

test('lines that are not messages are ignored, long lines and U+2028 survive', async t => {
  const w = world(t);
  await w.start();
  w.conns[0].stdout.write('{}\nnoise\n');
  const text = 'é\u2028'.repeat(100_000);
  w.agent({id: 1, method: 'x', params: {text}});
  await settle(100);
  assert.equal(w.conns[0].got.at(-1).params.text, text);
  w.conns[0].send({id: 1, result: {text}});
  await settle(100);
  assert.equal(w.reply(1).result.text, text);
  assert.equal(w.out.length, 2);
});

test('a server that fails right after every connection is not hammered', async t => {
  const w = world(t, {delays: [5, 1000]});
  await w.start();
  w.conns[0].drop();
  await settle(60);
  w.conns[1].drop();
  await settle(100);
  assert.equal(w.conns.length, 2);
});
