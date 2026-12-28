import assert from 'node:assert/strict';
import test from 'node:test';
import { testScreen } from '@flinbein/pappai-tui/testing';
import { MethodError } from '../src/runtime.mjs';
import { openForm } from '../src/terminal-form/app.mjs';

const LEASE = {id: 'L', name: 'work', lessorName: 'Ann'}, sleep = ms => new Promise(r => setTimeout(r, ms));
const row = (session, more = {}) => ({session, title: `Title ${session}`, updatedAt: Date.now() - 5 * 60_000, turn: null, lease: null, cwd: null, ...more});

async function world(t, {lent = {}, sessions = [], leases = [], folder = async ({cwd}) => ({cwd: cwd ?? '/home/ann'}), open = async () => ({}), run = async () => {}, size} = {}) {
  const s = await testScreen(size);
  t.after(() => s.close());
  const w = {...s, sessions, log: [], exits: 0};
  const api = {
    list: async x => { w.log.push(['list', x]); if (w.broken) throw new MethodError('account_unavailable', 'The account is away'); const found = w.sessions.filter(r => !x.search || r.title.includes(x.search)); return x.cursor ? {sessions: found.slice(2)} : {sessions: found.slice(0, w.page ?? 99), ...(w.page && found.length > w.page ? {cursor: 'C'} : {})}; },
    leases: async () => leases,
    folder: async x => { w.log.push(['folder', x]); return folder(x); },
    remove: async x => { w.log.push(['remove', x]); w.sessions = w.sessions.filter(r => r.session !== x.session); },
    open: async x => { w.log.push(['open', x]); return {command: 'prog', args: [], warnings: [], close: async () => { w.log.push(['close']); }, ...await open(x, w)}; },
  };
  w.shell = openForm(s.renderer, {form: {title: 'Codex', lent}, api, searchMs: 10, run: async x => { w.log.push(['run']); await run(x, w); }, onExit: () => { w.exits++; }});
  w.of = name => w.log.filter(([n]) => n === name).map(([, x]) => x);
  w.see = async what => { for (let i = 0; i < 100; i++) { const f = (await s.frame()).replace(/[\s│┃]+/g, ' '); if (typeof what === 'string' ? f.includes(what) : what.test(f)) return f; await sleep(10); } assert.fail(`${what} did not appear:\n${await s.frame()}`); };
  w.until = async fn => { for (let i = 0; i < 200; i++) { if (fn()) return; await sleep(10); } assert.fail('timeout'); };
  w.focus = async key => { assert.ok(w.shell.ui.focusKey(key), `no control ${key}\n${await s.frame()}`); };
  w.press = async key => { await w.focus(key); await s.key('enter'); };
  w.has = key => w.shell.ui.ring.some(e => e.key === key);
  w.fill = async (key, text) => { await w.focus(key); await s.key('u', {ctrl: true}); await s.key('k', {ctrl: true}); await s.type(text); };
  await w.see(/Sessions/);
  return w;
}

test('without sessions the form offers a new one, with the folder filled in', async t => {
  const w = await world(t);
  await w.see('There are no sessions yet');
  await w.key('enter');
  const f = await w.see('/home/ann');
  assert.match(f, /works with your permissions while this window is open/);
  assert.ok(!w.has('lease') && !f.includes('Save'));
  await w.fill('instructions', 'Be brief');
  w.sessions = [row('N')];
  await w.press('start');
  await w.until(() => w.of('close').length);
  assert.deepEqual(w.of('open'), [{instructions: 'Be brief', cwd: '/home/ann'}]);
  // Back in the list, on the session that was made.
  await w.see('Title N');
  assert.equal(w.shell.page, 'sessions');
  assert.equal(w.shell.ui.focused().key, 'open:N');
  assert.deepEqual(w.log.map(([n]) => n).filter(n => n !== 'folder'), ['list', 'open', 'run', 'close', 'list']);
});

test('a session without a lease of its own opens with what the call lends, in the folder that it had', async t => {
  const w = await world(t, {sessions: [row('A', {cwd: '/old'})]});
  assert.match(await w.see('Title A'), /5 min ago · no lease of its own · \/old/);
  await w.key('enter');
  await w.until(() => w.shell.ui.focused().key === 'open:A');
  assert.deepEqual(w.of('folder').at(-1), {cwd: '/old'});
  await w.press('open:A');
  await w.until(() => w.of('close').length);
  assert.deepEqual(w.of('open'), [{session: 'A', cwd: '/old'}]);
});

test('without a lent lease such a session does not open and says why', async t => {
  for (const [lent, reason] of [[null, /start this method with\s+your permissions/], [{problem: 'It does not let the agent run programs'}, /It does not let the agent run\s+programs/]]) {
    const w = await world(t, {lent, sessions: [row('A')]});
    await w.see('Title A');
    await w.press('session:A');
    await w.see(reason);
    assert.deepEqual([w.has('open:A'), w.has('folder:A'), w.has('delete:A')], [false, false, true]);
    assert.equal(w.shell.ui.focused().key, 'session:A');
    if (lent) { await w.press('nav:new'); await w.see(reason); assert.ok(!w.has('start')); }
  }
});

test('a session with a lease says whose it is and has no folder to choose', async t => {
  const w = await world(t, {lent: null, sessions: [row('A', {lease: LEASE, turn: {id: 'T', state: 'working'}})]});
  assert.match(await w.see('Title A'), /working/);
  await w.press('session:A');
  await w.see(/lease “work” of Ann, not with your\s+permissions/);
  assert.ok(!w.has('folder:A'));
  await w.press('open:A');
  await w.until(() => w.of('close').length);
  assert.deepEqual(w.of('open'), [{session: 'A'}]);
});

test('a new session on a lease: the binding is announced, and the folder follows the lease until it is typed', async t => {
  const leases = [{id: 'L1', name: 'one'}, {id: 'L2', name: 'two'}, {id: 'L3', name: 'three', problem: 'It is suspended'}];
  const w = await world(t, {lent: null, leases, folder: async ({lease}) => ({cwd: `/home/${lease}`})});
  await w.press('nav:new');
  assert.match(await w.see('Choose a lease'), /keeps this lease for good/);
  assert.ok(!w.has('start'));
  const pick = async name => { await w.press('lease'); await w.click(`${name}`); };
  await pick('one'); await w.see('/home/L1');
  await pick('two'); await w.see('/home/L2');
  await pick('three'); await w.see(/does not fit. It is suspended/);
  assert.ok(!w.has('start'));
  await pick('one'); await w.see('/home/L1');
  await w.fill('folder:new', '/typed');
  await pick('two');
  await w.see('/typed');
  await w.press('start');
  await w.until(() => w.of('close').length);
  assert.deepEqual(w.of('open'), [{lease: 'L2', cwd: '/typed'}]);
});

test('the leases that come late get the focus', async t => {
  const gate = Promise.withResolvers(), leases = [];
  const w = await world(t, {lent: null, leases: gate.promise.then(() => leases)});
  await w.see('There are no sessions yet');
  await w.key('enter');
  await w.see('Reading the leases');
  leases.push({id: 'L1', name: 'one'}); gate.resolve();
  await w.see('one');
  assert.equal(w.shell.ui.focused().key, 'lease');
});

test('without leases the form says what to do', async t => {
  const w = await world(t, {lent: null});
  await w.press('nav:new');
  await w.see('You have given this APP no lease');
  assert.ok(!w.has('start'));
});

test('a folder that does not open is an error of its field, and nothing typed is lost', async t => {
  const w = await world(t, {open: async ({cwd}) => { if (cwd === '/bad') throw new MethodError('invalid_input', 'The lease does not open this folder', {path: '/cwd'}); return {}; }});
  await w.press('nav:new'); await w.see('/home/ann');
  await w.fill('folder:new', '/bad'); await w.fill('instructions', 'KEEP');
  await w.press('start');
  const f = await w.see('does not open this folder');
  assert.match(f, /\/bad/); assert.match(f, /KEEP/);
  assert.deepEqual([w.of('run').length, w.shell.ui.focused().key], [0, 'folder:new']);
  await w.fill('folder:new', '/good');
  await w.press('start');
  await w.until(() => w.of('close').length);
  assert.deepEqual(w.of('open').at(-1), {instructions: 'KEEP', cwd: '/good'});
});

test('a list that cannot be read after the program is shown with its error', async t => {
  const w = await world(t, {run: async (_, w) => { w.broken = true; }});
  await w.press('nav:new'); await w.see('/home/ann');
  await w.press('start');
  await w.see('The account is away');
  assert.equal(w.shell.page, 'sessions');
});

test('one press opens one window, and its warnings are read before it', async t => {
  const gate = Promise.withResolvers(), w = await world(t, {sessions: [row('A', {lease: LEASE})], open: async () => { await gate.promise; return {warnings: ['The MCP connection X is not available']}; }});
  await w.see('Title A');
  await w.press('session:A');
  await w.press('open:A'); await w.press('open:A');
  gate.resolve();
  await w.see('X is not available');
  assert.deepEqual([w.of('open').length, w.of('run').length], [1, 0]);
  await w.key('enter');
  await w.until(() => w.of('close').length);
  assert.equal(w.of('run').length, 1);
});

test('a session is deleted only after a question', async t => {
  const w = await world(t, {sessions: [row('A'), row('B')]});
  await w.see('Title A');
  await w.press('session:A');
  await w.press('delete:A');
  await w.see('It cannot be brought');
  await w.key('enter');
  assert.deepEqual(w.of('remove'), []);
  await w.press('delete:A');
  await w.see('It cannot be brought');
  await w.key('right'); await w.key('enter');
  await w.until(() => w.of('remove').length);
  await w.see('Deleted.');
  assert.ok(!(await w.frame()).includes('Title A'));
});

test('the list shows changes after the program, finds, goes on and says when it cannot be read', async t => {
  const w = await world(t, {sessions: [row('A'), row('B'), row('C', {title: 'evil\x1b[31m\ntitle'})], run: async (_, w) => { w.sessions[0].title = 'Renamed'; }});
  assert.match(await w.see('Title A'), /evil \[31m title/);
  await w.press('session:A'); await w.press('open:A');
  await w.see('Renamed');
  await w.focus('search'); await w.type('B');
  await w.until(() => w.of('list').at(-1).search === 'B');
  assert.ok(!(await w.see('Title B')).includes('Renamed'));
  assert.equal(w.shell.ui.focused().key, 'search');
  w.page = 2;
  await w.key('backspace');
  await w.see('More');
  await w.press('more');
  await w.see('evil');
  w.broken = true;
  await w.focus('search'); await w.type('x');
  await w.see('The account is away');
  w.broken = false;
  await w.fill('search', '');
  await w.see('Renamed');
});

test('a small window has the same controls, and Ctrl+C leaves', async t => {
  const w = await world(t, {sessions: [row('A', {lease: LEASE})], size: {width: 60, height: 20}});
  await w.see('Title A');
  await w.press('session:A');
  await w.see('Open');
  await w.press('nav:new'); await w.see('/home/ann');
  await w.type('x');
  await w.key('c', {ctrl: true});
  assert.equal(w.exits, 1);
});
