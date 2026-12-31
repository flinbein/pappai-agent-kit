import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PassThrough } from 'node:stream';
import test from 'node:test';
import { MethodError } from '../src/runtime.mjs';
import { runTerminal, serveTerminals } from '../src/terminal.mjs';

const socket = () => process.platform === 'win32' ? `\\\\.\\pipe\\pappai-term-${process.pid}-${Math.random().toString(36).slice(2)}` : join(mkdtempSync(join(tmpdir(), 'term-')), 's');
const until = async fn => { for (let i = 0; i < 300; i++) { if (fn()) return; await new Promise(r => setTimeout(r, 10)); } throw new Error('timeout'); };

async function world(t, open) {
  const w = {visit: {}, wishes: [], asked: [], closed: 0, children: [], out: '', socketPath: socket()};
  const server = await serveTerminals({socketPath: w.socketPath, log: () => {}, agent: {openTerminal: async (method, input, ctx) => { w.asked.push([method, input, ctx.call]); return {...w.visit, open: async wish => { w.wishes.push(wish); return {command: 'prog', args: ['--env', 'TERM={{TERM}}', 'x'], close: async () => { w.closed++; }, ...await open?.(wish)}; }}; }}});
  w.server = server;
  t.after(() => server.close());
  w.run = ({reply, env = {}, call = {id: 'C', method: 'agent.terminal'}, ...options} = {}) => {
    const stdin = Object.assign(new PassThrough(), {isTTY: true, raw: [], setRawMode(on) { this.raw.push(on); }}), stdout = new PassThrough();
    stdout.on('data', d => { w.out += d; if (reply && `${d}`.includes('\x1b[c')) stdin.write(reply); });
    w.stdin = stdin;
    return runTerminal({socketPath: w.socketPath, input: {session: 'S'}, call, stdin, stdout, env, askMs: 100, noticeMs: 50, spawn: (command, args, o) => { const c = Object.assign(new EventEmitter(), {kill: s => { w.killed = s; c.emit('exit', null, s); }}); w.children.push({command, args, o, c}); return c; }, ...options});
  };
  w.child = async () => { await until(() => w.children.length); return w.children[0]; };
  return w;
}

test('the process of a call starts the program that the APP names and frees it at the end', async t => {
  const w = await world(t), done = w.run({reply: '\x1b[?62;4;9;22c'});
  const {command, args, o, c} = await w.child();
  assert.deepEqual([command, args, o.stdio], ['prog', ['--env', 'TERM=xterm-sixel', 'x'], 'inherit']);
  assert.deepEqual(w.asked, [['agent.terminal', {session: 'S'}, {id: 'C', method: 'agent.terminal'}]]);
  assert.deepEqual(w.stdin.raw, [true, false]);
  assert.equal(w.closed, 0);
  c.emit('exit', 0, null);
  assert.equal(await done, 0);
  await until(() => w.closed === 1);
});

test('a terminal that shows no images, or says nothing, keeps its name', async t => {
  for (const [reply, env, TERM] of [['\x1b[?1;2c', {TERM: 'screen'}, 'screen'], [undefined, {}, 'xterm-256color']]) {
    const w = await world(t), done = w.run({reply, env}), {args, c} = await w.child();
    assert.equal(args[1], `TERM=${TERM}`);
    c.emit('exit', 3, null);
    assert.equal(await done, 3);
  }
});

test('a refusal reaches the caller with its code', async t => {
  const w = await world(t, () => { throw new MethodError('lease_required', 'Give a lease', {path: '/lease'}); });
  await assert.rejects(w.run(), {name: 'MethodError', code: 'lease_required', message: 'Give a lease', data: {path: '/lease'}});
  const bug = await world(t, () => { throw new Error('secret'); });
  await assert.rejects(bug.run(), e => e.code === 'internal' && !e.message.includes('secret'));
  await assert.rejects(w.run({socketPath: socket(), connectMs: 60}), {code: 'account_unavailable'});
});

test('warnings are shown before the program', async t => {
  const w = await world(t, () => ({warnings: ['MCP X is not available']})), done = w.run({reply: '\x1b[?1;2c'});
  const {c} = await w.child();
  assert.match(w.out, /MCP X is not available/);
  c.emit('exit', 0, null); await done;
});

test('a cancelled call stops the program, and an APP that stops ends it', async t => {
  const w = await world(t), abort = new AbortController(), done = w.run({reply: '\x1b[?1;2c', signal: abort.signal});
  await w.child();
  abort.abort();
  await done;
  assert.equal(w.killed, 'SIGINT');
  await until(() => w.closed === 1);
  const v = await world(t, () => ({ended: Promise.resolve()})), gone = v.run({reply: '\x1b[?1;2c'});
  await v.child(); await gone;
  assert.equal(v.killed, 'SIGINT');
});

test('a call that ends while the window opens leaves nothing', async t => {
  const gate = Promise.withResolvers(), w = await world(t, () => gate.promise), abort = new AbortController();
  const done = w.run({signal: abort.signal}).catch(() => {});
  await until(() => w.asked.length);
  abort.abort();
  await done;
  await new Promise(r => setTimeout(r, 100)); // the APP hears of the end
  let discarded = 0;
  gate.resolve({discard: async () => { discarded = w.closed; }});
  await until(() => discarded === 1);
  assert.equal(w.children.length, 0);
});

// ---- A form

const FORM = {title: 'Codex', lent: null};
test('a form asks the APP, opens a program, closes it and opens another', async t => {
  const w = await world(t);
  w.visit = {form: FORM, list: async x => ({sessions: [x]}), remove: async () => { throw new MethodError('agent.busy', 'No', {path: '/x'}); }, folder: async () => { throw new Error('secret'); }};
  const seen = {};
  const code = await w.run({reply: '\x1b[?62;4c', openForm: async (form, api) => {
    seen.form = form;
    seen.list = await Promise.all([api.list({search: 'a'}), api.list({search: 'b'})]);
    await assert.rejects(api.remove({session: 'S'}), {name: 'MethodError', code: 'agent.busy', message: 'No', data: {path: '/x'}});
    await assert.rejects(api.folder({}), e => e.code === 'internal' && !e.message.includes('secret'));
    const one = await api.open({session: 'S'});
    seen.one = [one.command, one.args, one.warnings];
    await one.close();
    assert.equal(w.closed, 1);
    const two = await api.open({cwd: '/w'});
    seen.gone = two.ended.aborted;
    return 0;
  }});
  assert.deepEqual([code, seen.form, seen.list], [0, FORM, [{sessions: [{search: 'a'}]}, {sessions: [{search: 'b'}]}]]);
  assert.deepEqual([seen.one, seen.gone, w.wishes], [['prog', ['--env', 'TERM=xterm-sixel', 'x'], []], false, [{session: 'S'}, {cwd: '/w'}]]);
  await until(() => w.closed === 2);
  assert.equal(w.asked.length, 1, 'one visit');
});

test('a request of a form hears that the window is gone', async t => {
  const w = await world(t), heard = Promise.withResolvers();
  w.visit = {form: FORM, importSession: (x, {signal}) => { signal.addEventListener('abort', () => heard.resolve(x)); return new Promise(() => {}); }};
  const abort = new AbortController();
  await w.run({reply: '\x1b[?62;4c', signal: abort.signal, openForm: async (form, api) => { void api.importSession({session: 'S'}).catch(() => {}); await new Promise(r => setTimeout(r, 50)); return 0; }});
  assert.deepEqual(await heard.promise, {session: 'S'});
});

test('a form hears that its program must end, and that the APP is gone', async t => {
  const ends = [Promise.withResolvers(), Promise.withResolvers()], w = await world(t, () => ({ended: ends[w.wishes.length - 1].promise}));
  w.visit = {form: FORM};
  await w.run({openForm: async (_, api, {gone}) => {
    await api.open({});
    const two = await api.open({});
    assert.equal(w.closed, 1, 'a visit has one window');
    ends[0].resolve();
    await new Promise(r => setTimeout(r, 30));
    assert.equal(two.ended.aborted, false, 'the end of the first is not that of the second');
    ends[1].resolve();
    await until(() => two.ended.aborted);
    assert.equal(gone.aborted, false);
    await w.server.close();
    await until(() => gone.aborted);
    await assert.rejects(api.list({}), {code: 'account_unavailable'});
    return 0;
  }});
});

test('a program learns whether the terminal has the images of kitty', async t => {
  for (const [reply, kitty] of [['\x1b_Gi=31;OK\x1b\\\x1b[?62;22c', '1'], ['\x1b[?62;4;22c', '']]) {
    const w = await world(t, () => ({args: ['--env', 'IMAGES={{KITTY}}']})), done = w.run({reply}), {args, c} = await w.child();
    assert.deepEqual(args, ['--env', `IMAGES=${kitty}`]);
    c.emit('exit', 0, null);
    await done;
  }
});
